use std::io::{self, BufRead, Read, Write};

/// Both workers use bounded input, one monotonic sequence and an explicit flush.
pub(crate) fn exchange(
    max_input: u64,
    max_output: u64,
    mut input: impl BufRead,
    mut output: impl Write,
    mut process: impl FnMut(u32, &[u8]) -> io::Result<Vec<u8>>,
) -> io::Result<()> {
    let mut frame = Vec::new();
    for seq in 1..=u32::MAX {
        frame.clear();
        let size = input
            .by_ref()
            .take(max_input + 1)
            .read_until(b'\n', &mut frame)?;
        if size == 0 {
            return Ok(());
        }
        if frame.pop() != Some(b'\n') || frame.first() != Some(&b'{') {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let encoded = process(seq, &frame)?;
        if encoded.len() as u64 > max_output {
            return Err(io::ErrorKind::InvalidData.into());
        }
        output.write_all(&encoded)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
    Err(io::ErrorKind::InvalidData.into())
}
