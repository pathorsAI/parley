/// Streaming linear resampler from an arbitrary input rate to a target rate,
/// operating on mono `f32` samples and emitting `i16` PCM.
///
/// It keeps `prev`/`frac` state across calls so repeated `process` invocations
/// on successive audio callback buffers stay phase-continuous (no pitch drift or
/// clicks at buffer boundaries). Linear interpolation is more than adequate for
/// speech sent to an STT engine; a higher-quality polyphase resampler (rubato)
/// can replace this later without changing the interface.
pub struct LinearResampler {
    /// Input samples consumed per output sample (= in_rate / out_rate).
    step: f64,
    /// Fractional position in [0, 1) between `prev` and the current sample.
    frac: f64,
    prev: f32,
    has_prev: bool,
}

impl LinearResampler {
    pub fn new(in_rate: u32, out_rate: u32) -> Self {
        Self {
            step: in_rate as f64 / out_rate as f64,
            frac: 0.0,
            prev: 0.0,
            has_prev: false,
        }
    }

    /// Resample a mono `f32` buffer, appending `i16` PCM to `out`.
    pub fn process(&mut self, input: &[f32], out: &mut Vec<i16>) {
        // Every audio callback hands in a fresh `Vec`: size it once instead of
        // letting it grow (and reallocate) sample by sample.
        out.reserve(self.max_output_len(input.len()));
        for &cur in input {
            if !self.has_prev {
                self.prev = cur;
                self.has_prev = true;
                continue;
            }
            // Emit every output sample whose position falls between prev and cur.
            while self.frac < 1.0 {
                let v = self.prev + (cur - self.prev) * self.frac as f32;
                out.push((v.clamp(-1.0, 1.0) * 32767.0) as i16);
                self.frac += self.step;
            }
            self.frac -= 1.0;
            self.prev = cur;
        }
    }

    /// An upper bound on the samples one `process` call emits for `input_len`
    /// input samples: `input_len * out_rate / in_rate`, plus room for the
    /// carried fractional position.
    fn max_output_len(&self, input_len: usize) -> usize {
        (input_len as f64 / self.step).ceil() as usize + 2
    }
}

/// Little-endian byte representation of a PCM s16le buffer.
pub fn pcm_to_le_bytes(samples: &[i16]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(samples.len() * 2);
    for &s in samples {
        bytes.extend_from_slice(&s.to_le_bytes());
    }
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_reserved_capacity_covers_every_call() {
        for (in_rate, out_rate) in [
            (48_000, 16_000),
            (44_100, 16_000),
            (16_000, 16_000),
            (8_000, 16_000),
        ] {
            let mut r = LinearResampler::new(in_rate, out_rate);
            for len in [0, 1, 2, 3, 127, 441, 480, 512, 1024, 4096] {
                let input: Vec<f32> = (0..len).map(|i| ((i % 97) as f32 / 48.0) - 1.0).collect();
                let bound = r.max_output_len(input.len());
                let mut out = Vec::new();
                r.process(&input, &mut out);
                assert!(
                    out.len() <= bound,
                    "{in_rate}->{out_rate}, {len} in: {} > {bound}",
                    out.len()
                );
            }
        }
    }

    #[test]
    fn output_is_continuous_across_buffers() {
        // One long buffer and the same samples split into callbacks resample
        // to the same PCM.
        let input: Vec<f32> = (0..10_000).map(|i| (i as f32 * 0.01).sin()).collect();
        let mut whole = Vec::new();
        LinearResampler::new(44_100, 16_000).process(&input, &mut whole);
        let mut split = Vec::new();
        let mut r = LinearResampler::new(44_100, 16_000);
        for chunk in input.chunks(441) {
            let mut out = Vec::new();
            r.process(chunk, &mut out);
            split.extend(out);
        }
        assert_eq!(whole, split);
    }
}
