//! The Windows host control helper: `apps/desktop/src/hostControl/helperProtocol.ts` over stdin
//! and stdout. It reports what is on screen and posts the input it is told to; the app decides
//! everything else. Elsewhere it starts and answers every request with "unsupported".

#[cfg_attr(not(windows), allow(dead_code))]
mod protocol;
#[cfg(not(windows))]
mod unsupported;
#[cfg(windows)]
mod win;

use std::io::{self, BufRead, BufWriter, Write};
use std::sync::mpsc;
use std::thread;

use protocol::Parsed;
#[cfg(not(windows))]
use unsupported::Host;
#[cfg(windows)]
use win::Host;

/// Lines come from the request loop and the input watch thread, so one thread writes them all.
fn spawn_writer() -> (mpsc::Sender<String>, thread::JoinHandle<()>) {
    let (sender, receiver) = mpsc::channel::<String>();
    let writer = thread::spawn(move || {
        let mut out = BufWriter::new(io::stdout().lock());
        for line in receiver {
            if writeln!(out, "{line}").and_then(|()| out.flush()).is_err() {
                return;
            }
        }
    });
    (sender, writer)
}

fn main() {
    let (lines, writer) = spawn_writer();
    let mut host = Host::new(lines.clone());
    let _ = lines.send(protocol::ready_line());

    for line in io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let (id, answer) = match protocol::parse_line(&line) {
            Parsed::Ignored => continue,
            Parsed::Invalid { id, message } => (
                id,
                Err(protocol::HelperError::new(
                    protocol::ErrorCode::InvalidRequest,
                    message,
                )),
            ),
            Parsed::Request { id, request } => (id, host.handle(request)),
        };
        if lines.send(protocol::answer_line(id, &answer)).is_err() {
            break;
        }
    }

    // stdin closed: the app is gone or done. Unhook before exiting.
    host.shutdown();
    // The Windows host holds a line sender; it must go before the writer can finish.
    #[allow(clippy::drop_non_drop)]
    drop(host);
    drop(lines);
    let _ = writer.join();
}
