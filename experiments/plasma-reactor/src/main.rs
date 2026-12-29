mod art;
mod events;
mod hud;
mod options;
mod qwen;
mod renderer;
mod signals;

use std::{error::Error, sync::Arc, time::Instant};
use winit::{
    application::ApplicationHandler,
    dpi::LogicalSize,
    event::{ElementState, KeyEvent, MouseButton, WindowEvent},
    event_loop::{ActiveEventLoop, EventLoop},
    keyboard::{Key, KeyCode, NamedKey, PhysicalKey},
    window::{CursorIcon, Window, WindowId},
};

type AppError = Box<dyn Error>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Simulator,
    Agent,
}

impl Mode {
    fn title(self) -> &'static str {
        match self {
            Self::Simulator => "Имитатор · Plasma Reactor · Kepos",
            Self::Agent => "Агент Qwen · Plasma Reactor · Kepos",
        }
    }
}

#[derive(Default)]
struct Inputs {
    art_seed: Option<u32>,
    wireframe: bool,
    mock_events: bool,
    server: Option<events::EventServer>,
    qwen: Option<qwen::Feed>,
    source: Option<(String, String)>,
}

impl Inputs {
    fn prepare(options: options::Options) -> Result<Self, AppError> {
        // The art path returns before any file, listener or sampler is opened.
        if options.art_seed.is_some() {
            return Ok(Self {
                art_seed: options.art_seed,
                wireframe: options.wireframe,
                ..Self::default()
            });
        }
        let source = options
            .source
            .as_deref()
            .map(options::load_source)
            .transpose()?;
        let server = options.port.map(events::EventServer::start).transpose()?;
        if let Some(server) = &server {
            eprintln!(
                "Listening for work.message events at http://127.0.0.1:{}/v1/events",
                server.port()
            );
        }
        Ok(Self {
            art_seed: None,
            source,
            server,
            qwen: options.qwen.as_deref().map(qwen::Feed::start).transpose()?,
            wireframe: options.wireframe,
            mock_events: options.mock_events,
        })
    }
}

struct Reactor {
    art: Option<art::Playback>,
    wireframe: bool,
    window: Arc<Window>,
    renderer: renderer::Renderer,
    last_frame: Instant,
    time: f32,
    impulse: f32,
    occluded: bool,
    cursor: Option<[f32; 2]>,
    server: Option<events::EventServer>,
    qwen: Option<qwen::Feed>,
    api_label: String,
    mode: Mode,
    agent_error: bool,
    code_time: f32,
    simulator_signals: signals::EventSignals,
    agent_signals: signals::EventSignals,
    mock_clock: Option<signals::DemoClock>,
}

impl Reactor {
    fn open(event_loop: &ActiveEventLoop, inputs: Inputs) -> Result<Self, AppError> {
        let mode = if inputs.qwen.is_some() {
            Mode::Agent
        } else {
            Mode::Simulator
        };
        let art = inputs.art_seed.map(art::Playback::new);
        let attributes = Window::default_attributes()
            .with_title(if art.is_some() {
                "Арт · Plasma Reactor · Kepos"
            } else {
                mode.title()
            })
            .with_inner_size(if inputs.qwen.is_some() {
                LogicalSize::new(1220.0, 760.0)
            } else {
                LogicalSize::new(1140.0, 690.0)
            });
        let window = Arc::new(event_loop.create_window(attributes)?);
        let mut renderer =
            futures_lite::future::block_on(renderer::Renderer::new(window.clone(), art.is_some()))?;
        if let Some((name, text)) = inputs.source {
            renderer.hud.set_source(name, text);
        }
        let api_label = match (&inputs.server, inputs.mock_events) {
            (Some(server), true) => format!("127.0.0.1:{} + mock", server.port()),
            (Some(server), false) => format!("127.0.0.1:{}", server.port()),
            (None, true) => "Mock generator".to_owned(),
            (None, false) => "OFF".to_owned(),
        };
        let now = Instant::now();
        Ok(Self {
            art,
            wireframe: inputs.wireframe,
            window,
            renderer,
            last_frame: now,
            time: 0.0,
            impulse: 0.0,
            occluded: false,
            cursor: None,
            server: inputs.server,
            qwen: inputs.qwen,
            api_label,
            mode,
            agent_error: false,
            code_time: 0.0,
            simulator_signals: Default::default(),
            agent_signals: Default::default(),
            mock_clock: inputs.mock_events.then(|| signals::DemoClock::new(now)),
        })
    }

    fn agent(&self) -> Option<&qwen::Feed> {
        self.qwen.as_ref().filter(|_| self.mode == Mode::Agent)
    }

    fn switch(&mut self, mode: Mode) {
        if self.art.is_some() || mode == self.mode {
            return;
        }
        // Keep the same sampler and chat selection across switches. Only an
        // explicit visit to Agent can attach it from a simulator launch.
        if mode == Mode::Agent && self.qwen.is_none() {
            match qwen::Feed::start(std::ffi::OsStr::new("")) {
                Ok(feed) => self.qwen = Some(feed),
                Err(error) => {
                    eprintln!("Could not attach Qwen sampler: {error}");
                    self.agent_error = true;
                    self.request_frame();
                    return;
                }
            }
        }
        self.agent_error = false;
        self.mode = mode;
        self.window.set_title(mode.title());
        self.impulse = 0.0;
        self.renderer.reset_view();
        self.request_frame();
    }

    fn request_frame(&self) {
        let size = self.window.inner_size();
        if !self.occluded && size.width > 0 && size.height > 0 {
            self.window.request_redraw();
        }
    }

    fn draw(&mut self) -> Result<(), AppError> {
        if self.occluded {
            return Ok(());
        }
        let now = Instant::now();
        // Resume gently after moving the window, sleeping, or attaching a debugger.
        let elapsed = now - self.last_frame;
        let dt = elapsed.as_secs_f32().min(0.05);
        self.last_frame = now;
        if let Some(art) = &mut self.art {
            if art.advance(elapsed) {
                self.impulse = 0.32;
            }
            let dt = if art.paused { 0.0 } else { dt * 0.42 };
            self.time += dt;
            let info = hud::HudInfo {
                art: Some(art),
                wireframe: self.wireframe,
                ..Default::default()
            };
            self.renderer.draw(
                self.time,
                dt,
                self.impulse,
                &[[0.0; 4]; signals::CAPACITY],
                &info,
            )?;
            if !art.paused {
                self.impulse *= (-2.2 * dt).exp();
                self.request_frame();
            }
            return Ok(());
        }
        self.time += dt;
        if self.mode == Mode::Simulator {
            self.code_time += dt;
        }
        let mock_event = self.mock_clock.as_mut().and_then(|clock| clock.poll(now));
        let inbox = std::iter::from_fn(|| self.server.as_ref()?.try_recv()).take(64);
        for event in inbox.chain(mock_event) {
            self.simulator_signals
                .insert(&event.id, &event.source, event.demo, event.received_at);
            if self.mode == Mode::Simulator
                && now
                    .saturating_duration_since(event.received_at)
                    .as_secs_f32()
                    < 1.0
            {
                self.impulse = 1.0;
            }
        }
        if let Some(feed) = &mut self.qwen
            && feed.update(&mut self.agent_signals, now)
            && self.mode == Mode::Agent
        {
            self.impulse = 1.0;
        }
        let (signals, qwen) = match self.mode {
            Mode::Simulator => (&mut self.simulator_signals, None),
            Mode::Agent => (
                &mut self.agent_signals,
                self.qwen.as_ref().map(|feed| &feed.frame),
            ),
        };
        signals.update(now);
        let latest = signals.latest();
        let info = hud::HudInfo {
            art: None,
            wireframe: self.wireframe,
            active: signals.len(),
            latest: latest.map(|(source, _)| source),
            demo: latest.is_some_and(|(_, demo)| demo),
            api: &self.api_label,
            qwen,
            code_time: self.code_time,
            agent_error: self.agent_error,
        };
        self.renderer
            .draw(self.time, dt, self.impulse, &signals.slots(now), &info)?;
        self.impulse *= (-2.2 * dt).exp();
        self.request_frame();
        Ok(())
    }
}

#[derive(Default)]
struct App {
    reactor: Option<Reactor>,
    error: Option<AppError>,
    inputs: Option<Inputs>,
}

impl ApplicationHandler for App {
    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        let Some(inputs) = self.inputs.take() else {
            return;
        };
        match Reactor::open(event_loop, inputs) {
            Ok(reactor) => {
                reactor.request_frame();
                self.reactor = Some(reactor);
            }
            Err(error) => {
                self.error = Some(error);
                event_loop.exit();
            }
        }
    }

    fn window_event(&mut self, event_loop: &ActiveEventLoop, id: WindowId, event: WindowEvent) {
        let Some(reactor) = self.reactor.as_mut() else {
            return;
        };
        if reactor.window.id() != id {
            return;
        }
        match event {
            WindowEvent::CursorMoved { position, .. } if reactor.art.is_none() => {
                let point = position.to_logical::<f32>(reactor.window.scale_factor());
                let cursor = [point.x, point.y];
                reactor.cursor = Some(cursor);
                reactor
                    .window
                    .set_cursor(if reactor.renderer.action(cursor).is_some() {
                        CursorIcon::Pointer
                    } else {
                        CursorIcon::Default
                    });
            }
            WindowEvent::CursorLeft { .. } => reactor.cursor = None,
            WindowEvent::MouseInput {
                state: ElementState::Pressed,
                button: MouseButton::Left,
                ..
            } if reactor.art.is_none() => {
                match reactor.cursor.and_then(|p| reactor.renderer.action(p)) {
                    Some(hud::Action::Switch(mode)) => reactor.switch(*mode),
                    Some(hud::Action::Agent(command)) => {
                        if let Some(feed) = reactor.agent() {
                            feed.send(command);
                        }
                    }
                    None => {}
                }
            }
            WindowEvent::CloseRequested => event_loop.exit(),
            WindowEvent::KeyboardInput {
                event:
                    KeyEvent {
                        logical_key,
                        physical_key,
                        state: ElementState::Pressed,
                        repeat: false,
                        ..
                    },
                ..
            } => match logical_key {
                Key::Named(NamedKey::Escape) => event_loop.exit(),
                _ if reactor.art.is_some() => {
                    let art = reactor.art.as_mut().unwrap();
                    match physical_key {
                        PhysicalKey::Code(KeyCode::Space) => art.paused = !art.paused,
                        PhysicalKey::Code(KeyCode::ArrowLeft | KeyCode::ArrowRight) => {
                            if !art.turn(physical_key == PhysicalKey::Code(KeyCode::ArrowRight)) {
                                return;
                            }
                            reactor.impulse = 0.32;
                        }
                        PhysicalKey::Code(KeyCode::KeyW) => reactor.wireframe = !reactor.wireframe,
                        _ => return,
                    }
                    reactor.last_frame = Instant::now();
                    reactor.request_frame();
                }
                _ if physical_key == PhysicalKey::Code(KeyCode::Digit1) => {
                    reactor.switch(Mode::Simulator)
                }
                _ if physical_key == PhysicalKey::Code(KeyCode::Digit2) => {
                    reactor.switch(Mode::Agent)
                }
                _ if reactor
                    .agent()
                    .is_some_and(|feed| !feed.frame.chats().is_empty())
                    && matches!(
                        physical_key,
                        PhysicalKey::Code(
                            KeyCode::KeyT
                                | KeyCode::KeyN
                                | KeyCode::KeyP
                                | KeyCode::ArrowUp
                                | KeyCode::ArrowDown
                        )
                    ) =>
                {
                    let feed = reactor.agent().unwrap();
                    if physical_key == PhysicalKey::Code(KeyCode::KeyT) {
                        feed.send(&feed.frame.target("talk"));
                    } else if physical_key == PhysicalKey::Code(KeyCode::KeyN) {
                        feed.send(&feed.frame.target("new"));
                    } else if physical_key == PhysicalKey::Code(KeyCode::KeyP) {
                        feed.send(&feed.frame.target("project"));
                    } else {
                        let key = if physical_key == PhysicalKey::Code(KeyCode::ArrowUp) {
                            "prev"
                        } else {
                            "next"
                        };
                        let target = feed.frame.label(key);
                        if !target.is_empty() {
                            feed.send(&format!("select:{target}"));
                        }
                    }
                }
                _ if physical_key == PhysicalKey::Code(KeyCode::KeyH) => {
                    if let Some(feed) = reactor.agent() {
                        feed.suggest();
                    }
                }
                _ if physical_key == PhysicalKey::Code(KeyCode::KeyW) => {
                    reactor.wireframe = !reactor.wireframe;
                    reactor.request_frame();
                }
                Key::Named(NamedKey::Space) if reactor.mode == Mode::Simulator => {
                    reactor.impulse = 1.0
                }
                Key::Named(NamedKey::Enter) => {
                    if let Some(feed) = reactor.agent() {
                        feed.toggle_browser();
                    }
                }
                Key::Named(NamedKey::Tab) => {
                    reactor.renderer.toggle_hud();
                    reactor.request_frame();
                }
                _ => {}
            },
            WindowEvent::Resized(size) => {
                reactor.renderer.resize(size);
                reactor.request_frame();
            }
            WindowEvent::Occluded(hidden) => {
                reactor.occluded = hidden;
                reactor.last_frame = Instant::now();
                reactor.request_frame();
            }
            WindowEvent::RedrawRequested => {
                if let Err(error) = reactor.draw() {
                    self.error = Some(error);
                    event_loop.exit();
                }
            }
            _ => {}
        }
    }
}

fn main() -> Result<(), AppError> {
    let Some(options) = options::Options::parse(std::env::args_os().skip(1))? else {
        return Ok(());
    };
    let mut app = App {
        inputs: Some(Inputs::prepare(options)?),
        ..Default::default()
    };
    EventLoop::new()?.run_app(&mut app)?;
    app.error.map_or(Ok(()), Err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offline_startup_never_opens_inputs_even_if_called_without_parser() {
        let inputs = Inputs::prepare(options::Options {
            art_seed: Some(123),
            source: Some("absent.txt".into()),
            port: Some(0),
            mock_events: true,
            qwen: Some("absent.txt".into()),
            wireframe: true,
        })
        .unwrap();
        assert_eq!(inputs.art_seed, Some(123));
        assert!(inputs.wireframe && !inputs.mock_events);
        assert!(inputs.server.is_none() && inputs.source.is_none() && inputs.qwen.is_none());
    }
}
