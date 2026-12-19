//! Serial cancellable probe worker thread for streaming waveform and duration extraction.

use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    thread,
};

use blocksuite_editor::block_flow::{AudioProbeResult, AudioResourceKey, notify_audio_wakeup};
use parking_lot::Mutex;

use crate::decode_stream::probe_audio_bytes;

use super::{
    ERR_PLAYBACK_UNAVAILABLE, ERR_UNSUPPORTED_OR_CORRUPT, EngineInner, IdleNotifier,
    playback_matches_resource,
};

pub(super) struct ProbeJob {
    pub(super) key: AudioResourceKey,
    pub(super) mime_type: String,
    pub(super) bytes: Arc<Vec<u8>>,
    pub(super) cancel: Arc<AtomicBool>,
}

pub(super) fn spawn_probe_worker_if_needed(
    state: &Arc<Mutex<EngineInner>>,
    counter: &Arc<AtomicUsize>,
    idle_notify: &Arc<IdleNotifier>,
) {
    {
        let mut inner = state.lock();
        if inner.probe_worker_running || inner.probe_queue.is_empty() {
            return;
        }
        inner.probe_worker_running = true;
    }

    let state_arc = Arc::clone(state);
    let counter_arc = Arc::clone(counter);
    let idle_arc = Arc::clone(idle_notify);
    counter.fetch_add(1, Ordering::AcqRel);

    let spawn_res = thread::Builder::new()
        .name("affine-audio-probe".to_string())
        .spawn(move || {
            struct ProbeWorkerGuard {
                state: Arc<Mutex<EngineInner>>,
                counter: Arc<AtomicUsize>,
                idle_notify: Arc<IdleNotifier>,
                cleared_running: bool,
            }
            impl Drop for ProbeWorkerGuard {
                fn drop(&mut self) {
                    if !self.cleared_running {
                        let mut inner = self.state.lock();
                        inner.probe_worker_running = false;
                    }
                    self.counter.fetch_sub(1, Ordering::AcqRel);
                    self.idle_notify.notify_all();
                }
            }

            let mut guard = ProbeWorkerGuard {
                state: Arc::clone(&state_arc),
                counter: counter_arc,
                idle_notify: idle_arc,
                cleared_running: false,
            };

            loop {
                let job = {
                    let mut inner = state_arc.lock();
                    match inner.probe_queue.pop_front() {
                        Some(job) => job,
                        None => {
                            inner.probe_worker_running = false;
                            guard.cleared_running = true;
                            break;
                        }
                    }
                };

                if job.cancel.load(Ordering::Relaxed) {
                    continue;
                }

                let outcome = catch_unwind(AssertUnwindSafe(|| {
                    probe_audio_bytes(Arc::clone(&job.bytes), &job.mime_type, &job.cancel)
                }));

                if job.cancel.load(Ordering::Relaxed) {
                    continue;
                }

                let result = match outcome {
                    Ok(Ok(probed)) => AudioProbeResult::Ready(probed.metadata),
                    Ok(Err(err)) => {
                        log::warn!("audio probe failed for {}: {err}", job.key.source_id);
                        AudioProbeResult::Failed(ERR_UNSUPPORTED_OR_CORRUPT.to_string())
                    }
                    Err(_) => {
                        log::warn!("audio probe worker panicked for {}", job.key.source_id);
                        AudioProbeResult::Failed(ERR_UNSUPPORTED_OR_CORRUPT.to_string())
                    }
                };

                let wake_scopes = {
                    let mut inner = state_arc.lock();
                    let still_current = inner
                        .inflight_probes
                        .get(&job.key)
                        .is_some_and(|c| Arc::ptr_eq(c, &job.cancel));
                    if !still_current {
                        continue;
                    }
                    inner.inflight_probes.remove(&job.key);
                    if let AudioProbeResult::Ready(ref meta) = result {
                        for entry in inner.snapshots.values_mut() {
                            if playback_matches_resource(&entry.key, &job.key)
                                && entry.snapshot.duration_secs <= 0.0
                            {
                                entry.snapshot.duration_secs = meta.duration_secs;
                            }
                        }
                    }
                    inner.insert_settled_probe(job.key.clone(), result);
                    let mut scopes = inner.drain_retry_scopes();
                    if !scopes.contains(&job.key.scope_id) {
                        scopes.push(job.key.scope_id);
                    }
                    scopes
                };

                for scope_id in wake_scopes {
                    notify_audio_wakeup(Some(scope_id));
                }
            }
        });

    if let Err(err) = spawn_res {
        log::warn!("failed to spawn audio probe thread: {err}");
        counter.fetch_sub(1, Ordering::AcqRel);
        let wake_scopes: Vec<u64> = {
            let mut inner = state.lock();
            inner.probe_worker_running = false;
            let mut scopes = inner.drain_retry_scopes();
            while let Some(job) = inner.probe_queue.pop_front() {
                inner.inflight_probes.remove(&job.key);
                inner.insert_settled_probe(
                    job.key.clone(),
                    AudioProbeResult::Failed(ERR_PLAYBACK_UNAVAILABLE.to_string()),
                );
                if !scopes.contains(&job.key.scope_id) {
                    scopes.push(job.key.scope_id);
                }
            }
            scopes
        };
        idle_notify.notify_all();
        for scope_id in wake_scopes {
            notify_audio_wakeup(Some(scope_id));
        }
    }
}
