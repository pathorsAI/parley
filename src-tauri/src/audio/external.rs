//! An [`AudioSource`] fed from outside the process: an extension streaming
//! PCM into the meeting over its local WebSocket (see
//! `extensions::live`). The socket side pushes 16 kHz mono `i16` chunks into
//! the sender half; this source forwards them to the capture channel like any
//! device would, and stops when the meeting's gate clears or the sender is
//! dropped (the socket closed or the stream was detached).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use tokio::sync::mpsc::UnboundedSender;

use super::AudioSource;

pub struct ExternalAudio {
    /// Taken by `start`: a source starts once.
    rx: Mutex<Option<Receiver<Vec<i16>>>>,
}

impl ExternalAudio {
    /// A source and the inlet that feeds it.
    pub fn channel() -> (std::sync::mpsc::Sender<Vec<i16>>, ExternalAudio) {
        let (tx, rx) = std::sync::mpsc::channel();
        (
            tx,
            ExternalAudio {
                rx: Mutex::new(Some(rx)),
            },
        )
    }
}

impl AudioSource for ExternalAudio {
    fn start(
        &self,
        tx: UnboundedSender<Vec<i16>>,
        running: Arc<AtomicBool>,
    ) -> anyhow::Result<JoinHandle<()>> {
        let rx = self
            .rx
            .lock()
            .unwrap()
            .take()
            .ok_or_else(|| anyhow::anyhow!("external audio source already started"))?;
        Ok(std::thread::Builder::new()
            .name("parley-external-audio".into())
            .spawn(move || {
                while running.load(Ordering::SeqCst) {
                    match rx.recv_timeout(Duration::from_millis(100)) {
                        Ok(chunk) => {
                            if tx.send(chunk).is_err() {
                                break;
                            }
                        }
                        Err(RecvTimeoutError::Timeout) => {}
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                }
            })?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwards_until_the_inlet_closes() {
        let (inlet, source) = ExternalAudio::channel();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let running = Arc::new(AtomicBool::new(true));
        let handle = source.start(tx, running).unwrap();
        inlet.send(vec![1, 2, 3]).unwrap();
        drop(inlet);
        handle.join().unwrap();
        assert_eq!(rx.try_recv().unwrap(), vec![1, 2, 3]);
        assert!(rx.try_recv().is_err());
        assert!(source.start(tokio::sync::mpsc::unbounded_channel().0, Arc::default()).is_err());
    }

    #[test]
    fn stops_when_the_gate_clears() {
        let (_inlet, source) = ExternalAudio::channel();
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let running = Arc::new(AtomicBool::new(true));
        let handle = source.start(tx, running.clone()).unwrap();
        running.store(false, Ordering::SeqCst);
        handle.join().unwrap();
    }
}
