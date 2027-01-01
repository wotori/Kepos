//! Observe accepted transitions of the existing single-file workflow. Only
//! the workflow chooses an edge. No path, draft or check output is recorded.
//! The caller finishes the receipt together with the durable owner turn.
use super::{Error, Host, Output, Response, Step};
use crate::store::native::studio::Trace;
use std::collections::BTreeMap;

pub(super) struct FileTrace {
    pub trace: Trace,
    visits: BTreeMap<&'static str, u16>,
    current: Step,
    tokens: Option<u64>,
}

impl FileTrace {
    pub fn start(
        host: &Host,
        output: &Output,
        branch: &str,
        model: &str,
    ) -> Result<Option<Self>, Error> {
        if !host.studio_allowed() || output.chat_id.is_empty() || output.turn_id.is_empty() {
            return Ok(None);
        }
        let mut trace = Trace::start(
            host,
            "file",
            1,
            model,
            Some((&output.chat_id, branch, &output.turn_id)),
            None,
            None,
        )?;
        trace.start_node(host, "bind", 1)?;
        Ok(Some(Self {
            trace,
            visits: BTreeMap::new(),
            current: Step::Bind,
            tokens: output.tokens,
        }))
    }

    pub fn advance(
        &mut self,
        host: &Host,
        response: &Response,
        total: Option<u64>,
    ) -> Result<(), Error> {
        let target = match response {
            Response::Propose { step, .. } => Some(*step),
            Response::Receipt { .. } => None,
            _ => return Err(Error::Invalid),
        };
        let (outcome, node) = edge(self.current, target).ok_or(Error::Invalid)?;
        let tokens = match self.current {
            Step::Bind => self.tokens,
            Step::Draft => total
                .zip(self.tokens)
                .and_then(|(new, old)| new.checked_sub(old)),
            _ => None,
        };
        self.tokens = total;
        self.trace
            .finish_node(host, outcome, Some(node), tokens, &[])?;
        let visit = self.visits.entry(node).or_default();
        *visit += 1;
        self.trace.start_node(host, node, *visit)?;
        if let Some(next) = target {
            self.current = next;
        }
        Ok(())
    }
}

fn edge(from: Step, to: Option<Step>) -> Option<(&'static str, &'static str)> {
    use Step::*;
    Some(match (from, to) {
        (Bind, Some(Draft)) => ("bound", "draft"),
        (Bind, Some(Probe)) => ("probe", "probe"),
        (Probe, Some(Draft)) => ("failed", "draft"),
        (Probe, None) => ("checked", "receipt"),
        (Verify | Probe, Some(CompareOutput)) => ("output", "compare"),
        (Draft, Some(Verify)) => ("valid", "verify"),
        (Draft | Verify | CompareOutput, Some(Draft)) => ("repair", "draft"),
        (Draft | Verify | CompareOutput, None) => ("done", "receipt"),
        _ => return None,
    })
}
