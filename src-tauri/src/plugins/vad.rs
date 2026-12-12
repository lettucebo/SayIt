use std::io::Cursor;
use std::sync::{Arc, OnceLock};

use tract_onnx::prelude::*;

use super::audio_recorder::encode_wav;

const MODEL_BYTES: &[u8] = include_bytes!("../../resources/silero_vad.onnx");

const SAMPLE_RATE: u32 = 16_000;
const CONTEXT_SAMPLES: usize = 64;
const CHUNK_SAMPLES: usize = 512;
const MODEL_INPUT_SAMPLES: usize = CONTEXT_SAMPLES + CHUNK_SAMPLES;
const STATE_ELEMENTS: usize = 2 * 128;
const RESAMPLER_TAPS: isize = 63;

const SPEECH_ENTER_THRESHOLD: f32 = 0.5;
const SPEECH_EXIT_THRESHOLD: f32 = 0.35;
const MERGE_GAP_SAMPLES: usize = 16_000;
const MIN_SEGMENT_SAMPLES: usize = 4_000;
const SPEECH_PADDING_SAMPLES: usize = 8_000;
const SEAM_SILENCE_SAMPLES: usize = 4_800;

pub(crate) const MAX_VAD_RAW_AUDIO_BYTES: usize = 80 * 1024 * 1024;
const MAX_VAD_RESAMPLED_SAMPLES: usize = MAX_VAD_RAW_AUDIO_BYTES / 2;

static MODEL: OnceLock<Result<Arc<TypedSimplePlan>, String>> = OnceLock::new();

pub(crate) enum PreparedWav {
    Original,
    Trimmed(Vec<u8>),
    Silence,
}

fn within_raw_audio_ceiling(raw_len: usize) -> bool {
    raw_len <= MAX_VAD_RAW_AUDIO_BYTES
}

fn load_model() -> Result<Arc<TypedSimplePlan>, String> {
    let sr_fact = TypedFact::try_from(tensor0(SAMPLE_RATE as i64))
        .map_err(|error| format!("failed to create fixed Silero sample-rate fact: {error}"))?;
    let model = onnx()
        .model_for_read(&mut Cursor::new(MODEL_BYTES))
        .map_err(|error| format!("failed to parse embedded Silero VAD model: {error}"))?
        .with_input_fact(0, f32::fact([1, MODEL_INPUT_SAMPLES]).into())
        .map_err(|error| format!("failed to set Silero audio input fact: {error}"))?
        .with_input_fact(1, f32::fact([2, 1, 128]).into())
        .map_err(|error| format!("failed to set Silero state input fact: {error}"))?
        .with_input_fact(2, sr_fact.into())
        .map_err(|error| format!("failed to set Silero sample-rate input fact: {error}"))?
        .into_optimized()
        .map_err(|error| format!("failed to optimize embedded Silero VAD model: {error}"))?;

    model
        .into_runnable()
        .map_err(|error| format!("failed to build Silero VAD plan: {error}"))
}

fn model() -> Result<&'static Arc<TypedSimplePlan>, String> {
    MODEL
        .get_or_init(load_model)
        .as_ref()
        .map_err(ToOwned::to_owned)
}

pub(crate) fn speech_probabilities(samples_16k: &[i16]) -> Result<Vec<f32>, String> {
    let plan = model()?;
    let mut state = vec![0.0_f32; STATE_ELEMENTS];
    let mut context = [0.0_f32; CONTEXT_SAMPLES];
    let chunk_count = samples_16k.len().div_ceil(CHUNK_SAMPLES);
    let mut probabilities = Vec::new();
    probabilities
        .try_reserve_exact(chunk_count)
        .map_err(|error| format!("failed to allocate Silero probability buffer: {error}"))?;

    let mut input = vec![0.0_f32; MODEL_INPUT_SAMPLES];
    for chunk in samples_16k.chunks(CHUNK_SAMPLES) {
        input[..CONTEXT_SAMPLES].copy_from_slice(&context);
        for (output, &sample) in input[CONTEXT_SAMPLES..CONTEXT_SAMPLES + chunk.len()]
            .iter_mut()
            .zip(chunk)
        {
            *output = f32::from(sample) / 32_768.0;
        }
        input[CONTEXT_SAMPLES + chunk.len()..].fill(0.0);

        let audio_tensor = Tensor::from_shape(&[1, MODEL_INPUT_SAMPLES], &input)
            .map_err(|error| format!("failed to build Silero audio tensor: {error}"))?;
        let state_tensor = Tensor::from_shape(&[2, 1, 128], &state)
            .map_err(|error| format!("failed to build Silero state tensor: {error}"))?;
        let outputs = plan
            .run(tvec!(
                audio_tensor.into_tvalue(),
                state_tensor.into_tvalue(),
                tensor0(SAMPLE_RATE as i64).into_tvalue(),
            ))
            .map_err(|error| format!("Silero VAD inference failed: {error}"))?;

        let probability = outputs
            .first()
            .ok_or_else(|| "Silero VAD returned no speech probability".to_string())?
            .cast_to_scalar::<f32>()
            .map_err(|error| format!("Silero VAD probability was not scalar f32: {error}"))?;
        if !probability.is_finite() {
            return Err(format!(
                "Silero VAD returned a non-finite probability: {probability}"
            ));
        }
        probabilities.push(probability);

        let next_state = outputs
            .get(1)
            .ok_or_else(|| "Silero VAD returned no recurrent state".to_string())?
            .try_as_plain_ram()
            .map_err(|error| format!("Silero VAD recurrent state is unavailable: {error}"))?
            .as_slice::<f32>()
            .map_err(|error| format!("Silero VAD recurrent state is not f32: {error}"))?;
        if next_state.len() != STATE_ELEMENTS {
            return Err(format!(
                "Silero VAD returned {} state values, expected {STATE_ELEMENTS}",
                next_state.len()
            ));
        }
        state.clear();
        state
            .try_reserve_exact(STATE_ELEMENTS)
            .map_err(|error| format!("failed to allocate Silero state buffer: {error}"))?;
        state.extend_from_slice(next_state);

        if chunk.len() >= CONTEXT_SAMPLES {
            let context_start = CONTEXT_SAMPLES + chunk.len() - CONTEXT_SAMPLES;
            context.copy_from_slice(&input[context_start..context_start + CONTEXT_SAMPLES]);
        } else {
            let retained = CONTEXT_SAMPLES - chunk.len();
            context.copy_within(chunk.len().., 0);
            context[retained..].fill(0.0);
            for (output, &sample) in context[retained..].iter_mut().zip(chunk) {
                *output = f32::from(sample) / 32_768.0;
            }
        }
    }

    Ok(probabilities)
}

pub(crate) fn speech_segments(probabilities: &[f32]) -> Vec<(u32, u32)> {
    let mut segments = Vec::new();
    let mut active_start = None;

    for (chunk_index, probability) in probabilities.iter().copied().enumerate() {
        match active_start {
            None if probability >= SPEECH_ENTER_THRESHOLD => {
                active_start = Some(chunk_index * CHUNK_SAMPLES);
            }
            Some(start) if probability < SPEECH_EXIT_THRESHOLD => {
                let end = chunk_index * CHUNK_SAMPLES;
                segments.push((start, end));
                active_start = None;
            }
            _ => {}
        }
    }

    if let Some(start) = active_start {
        segments.push((start, probabilities.len() * CHUNK_SAMPLES));
    }

    let mut merged: Vec<(usize, usize)> = Vec::new();
    for (start, end) in segments {
        match merged.last_mut() {
            Some((_, previous_end)) if start.saturating_sub(*previous_end) < MERGE_GAP_SAMPLES => {
                *previous_end = end;
            }
            _ => merged.push((start, end)),
        }
    }

    merged
        .into_iter()
        .filter_map(|(start, end)| {
            if end.saturating_sub(start) < MIN_SEGMENT_SAMPLES {
                return None;
            }
            Some((u32::try_from(start).ok()?, u32::try_from(end).ok()?))
        })
        .collect()
}

fn trimmed_sample_count(samples_len: usize, segments: &[(u32, u32)]) -> Result<usize, String> {
    let mut total = 0_usize;
    for (segment_index, &(start, end)) in segments.iter().enumerate() {
        if segment_index > 0 {
            total = total
                .checked_add(SEAM_SILENCE_SAMPLES)
                .ok_or_else(|| "VAD trimmed length overflowed".to_string())?;
        }
        let speech_start = start as usize;
        let speech_end = end as usize;
        let padded_start = speech_start.saturating_sub(SPEECH_PADDING_SAMPLES);
        let padded_end = speech_end
            .saturating_add(SPEECH_PADDING_SAMPLES)
            .min(samples_len);
        let retained_len = padded_end.checked_sub(padded_start).ok_or_else(|| {
            format!("VAD segment [{speech_start}, {speech_end}) is outside {samples_len} samples")
        })?;
        total = total
            .checked_add(retained_len)
            .ok_or_else(|| "VAD trimmed length overflowed".to_string())?;
    }
    Ok(total)
}

pub(crate) fn trim(samples_16k: &[i16], segments: &[(u32, u32)]) -> Result<Vec<i16>, String> {
    let output_len = trimmed_sample_count(samples_16k.len(), segments)?;
    let mut trimmed = Vec::new();
    trimmed
        .try_reserve_exact(output_len)
        .map_err(|error| format!("failed to allocate trimmed audio buffer: {error}"))?;

    for (segment_index, &(start, end)) in segments.iter().enumerate() {
        if segment_index > 0 {
            trimmed.resize(trimmed.len() + SEAM_SILENCE_SAMPLES, 0);
        }

        let speech_start = start as usize;
        let speech_end = end as usize;
        let padded_start = speech_start.saturating_sub(SPEECH_PADDING_SAMPLES);
        let padded_end = speech_end
            .saturating_add(SPEECH_PADDING_SAMPLES)
            .min(samples_16k.len());
        let retained = samples_16k.get(padded_start..padded_end).ok_or_else(|| {
            format!(
                "VAD segment [{speech_start}, {speech_end}) is outside {} samples",
                samples_16k.len()
            )
        })?;
        trimmed.extend_from_slice(retained);
    }
    Ok(trimmed)
}

fn decode_wav_to_mono(wav_data: &[u8]) -> Result<(Vec<i16>, u32, u16), String> {
    let mut reader = hound::WavReader::new(Cursor::new(wav_data))
        .map_err(|error| format!("failed to parse WAV: {error}"))?;
    let spec = reader.spec();
    if spec.sample_format != hound::SampleFormat::Int {
        return Err("VAD requires integer PCM WAV input".to_string());
    }
    if spec.bits_per_sample != 16 {
        return Err(format!(
            "VAD requires 16-bit PCM WAV input, found {} bits",
            spec.bits_per_sample
        ));
    }
    if spec.channels == 0 {
        return Err("VAD WAV contains zero channels".to_string());
    }
    if spec.sample_rate == 0 {
        return Err("VAD WAV contains a zero sample rate".to_string());
    }

    let channels = usize::from(spec.channels);
    let expected_frames = reader.duration() as usize;
    let mut mono = Vec::new();
    mono.try_reserve_exact(expected_frames)
        .map_err(|error| format!("failed to allocate decoded WAV buffer: {error}"))?;

    let mut channel_index = 0;
    let mut frame_sum = 0_i64;
    for sample in reader.samples::<i16>() {
        let sample =
            sample.map_err(|error| format!("failed to decode 16-bit WAV sample: {error}"))?;
        frame_sum += i64::from(sample);
        channel_index += 1;
        if channel_index == channels {
            let averaged = (frame_sum / channels as i64)
                .clamp(i64::from(i16::MIN), i64::from(i16::MAX)) as i16;
            mono.push(averaged);
            channel_index = 0;
            frame_sum = 0;
        }
    }
    if channel_index != 0 {
        return Err("VAD WAV ended in the middle of an audio frame".to_string());
    }

    Ok((mono, spec.sample_rate, spec.channels))
}

fn gcd(mut left: u64, mut right: u64) -> u64 {
    while right != 0 {
        let remainder = left % right;
        left = right;
        right = remainder;
    }
    left
}

fn sinc(value: f64) -> f64 {
    if value.abs() < f64::EPSILON {
        1.0
    } else {
        let pi_value = std::f64::consts::PI * value;
        pi_value.sin() / pi_value
    }
}

fn build_resampler_phases(input_rate: u32) -> Result<Vec<Vec<f64>>, String> {
    let output_rate = u64::from(SAMPLE_RATE);
    let input_rate = u64::from(input_rate);
    let divisor = gcd(input_rate, output_rate);
    let phase_count = usize::try_from(output_rate / divisor)
        .map_err(|_| "rational resampling phase count does not fit memory".to_string())?;
    let cutoff = (6_000.0_f64.min(0.45 * input_rate as f64)) / input_rate as f64;
    let radius = RESAMPLER_TAPS / 2;
    let hamming_denominator = (RESAMPLER_TAPS - 1) as f64;
    let mut phases = Vec::new();
    phases
        .try_reserve_exact(phase_count)
        .map_err(|error| format!("failed to allocate FIR resampler phases: {error}"))?;

    for phase_index in 0..phase_count {
        let fractional_phase = (phase_index as u64 * divisor) as f64 / output_rate as f64;
        let mut coefficients = Vec::new();
        coefficients
            .try_reserve_exact(RESAMPLER_TAPS as usize)
            .map_err(|error| format!("failed to allocate FIR coefficients: {error}"))?;
        let mut coefficient_sum = 0.0;
        for offset in -radius..=radius {
            let tap_distance = offset as f64 - fractional_phase;
            let window_position = tap_distance / hamming_denominator;
            let window = if tap_distance.abs() <= radius as f64 {
                0.54 + 0.46 * (2.0 * std::f64::consts::PI * window_position).cos()
            } else {
                0.0
            };
            let coefficient = 2.0 * cutoff * sinc(2.0 * cutoff * tap_distance) * window;
            coefficient_sum += coefficient;
            coefficients.push(coefficient);
        }
        if !coefficient_sum.is_finite() || coefficient_sum.abs() < f64::EPSILON {
            return Err("FIR resampler produced an invalid coefficient sum".to_string());
        }
        for coefficient in &mut coefficients {
            *coefficient /= coefficient_sum;
        }
        phases.push(coefficients);
    }

    Ok(phases)
}

pub(crate) fn resample_to_16k(samples: &[i16], input_rate: u32) -> Result<Vec<i16>, String> {
    if input_rate == 0 {
        return Err("cannot resample a zero sample rate".to_string());
    }
    if input_rate == SAMPLE_RATE {
        return Ok(samples.to_vec());
    }

    let input_len = u64::try_from(samples.len())
        .map_err(|_| "input sample count does not fit the resampler".to_string())?;
    let output_len = input_len
        .saturating_mul(u64::from(SAMPLE_RATE))
        .saturating_add(u64::from(input_rate) - 1)
        / u64::from(input_rate);
    let output_len = usize::try_from(output_len)
        .map_err(|_| "resampled sample count does not fit this platform".to_string())?;
    if output_len > MAX_VAD_RESAMPLED_SAMPLES {
        return Err(format!(
            "resampling would produce {output_len} samples, exceeding the safety ceiling"
        ));
    }

    let phases = build_resampler_phases(input_rate)?;
    let divisor = gcd(u64::from(input_rate), u64::from(SAMPLE_RATE));
    let radius = RESAMPLER_TAPS / 2;
    let mut output = Vec::new();
    output
        .try_reserve_exact(output_len)
        .map_err(|error| format!("failed to allocate resampled audio: {error}"))?;

    for output_index in 0..output_len {
        let source_position_numerator = (output_index as u64).saturating_mul(u64::from(input_rate));
        let source_base = source_position_numerator / u64::from(SAMPLE_RATE);
        let phase_remainder = source_position_numerator % u64::from(SAMPLE_RATE);
        let phase_index = usize::try_from(phase_remainder / divisor)
            .map_err(|_| "FIR phase index does not fit memory".to_string())?;
        let coefficients = phases
            .get(phase_index)
            .ok_or_else(|| "FIR phase index is out of range".to_string())?;

        let mut sample = 0.0_f64;
        for (tap_index, &coefficient) in coefficients.iter().enumerate() {
            let offset = tap_index as isize - radius;
            let source_index = source_base as i128 + offset as i128;
            if let Ok(source_index) = usize::try_from(source_index) {
                if let Some(input_sample) = samples.get(source_index) {
                    sample += f64::from(*input_sample) * coefficient;
                }
            }
        }
        let sample = sample
            .round()
            .clamp(f64::from(i16::MIN), f64::from(i16::MAX));
        output.push(sample as i16);
    }

    Ok(output)
}

fn decode_prepare_inputs(wav_data: &[u8]) -> Result<(Vec<i16>, bool), String> {
    let (mono, input_rate, channels) = decode_wav_to_mono(wav_data)?;
    let samples_16k = if input_rate == SAMPLE_RATE {
        mono
    } else {
        resample_to_16k(&mono, input_rate)?
    };
    let is_original_16k_mono = input_rate == SAMPLE_RATE && channels == 1;
    Ok((samples_16k, is_original_16k_mono))
}

fn prepare_wav_inner(
    wav_data: &[u8],
    infer: impl FnOnce(&[i16]) -> Result<Vec<f32>, String>,
) -> Result<PreparedWav, String> {
    let (samples_16k, is_original_16k_mono) = decode_prepare_inputs(wav_data)?;
    let probabilities = infer(&samples_16k)?;
    let segments = speech_segments(&probabilities);
    if segments.is_empty() {
        return Ok(PreparedWav::Silence);
    }

    let trimmed_len = trimmed_sample_count(samples_16k.len(), &segments)?;
    if trimmed_len >= samples_16k.len() {
        if is_original_16k_mono {
            return Ok(PreparedWav::Original);
        }
        let encoded = encode_wav(&samples_16k, SAMPLE_RATE)
            .map_err(|error| format!("failed to encode resampled WAV without trimming: {error}"))?;
        return Ok(PreparedWav::Trimmed(encoded));
    }

    let trimmed = trim(&samples_16k, &segments)?;
    let encoded = encode_wav(&trimmed, SAMPLE_RATE)
        .map_err(|error| format!("failed to encode VAD-trimmed WAV: {error}"))?;
    Ok(PreparedWav::Trimmed(encoded))
}

fn prepare_wav_with_inference(
    original: &[u8],
    infer: impl FnOnce(&[i16]) -> Result<Vec<f32>, String>,
) -> PreparedWav {
    if !within_raw_audio_ceiling(original.len()) {
        log::warn!(
            "[vad] Raw WAV exceeds the {} byte safety ceiling; sending original audio unchanged",
            MAX_VAD_RAW_AUDIO_BYTES
        );
        return PreparedWav::Original;
    }

    match prepare_wav_inner(original, infer) {
        Ok(prepared) => prepared,
        Err(error) => {
            log::warn!("[vad] Failed to prepare WAV ({error}); sending original audio unchanged");
            PreparedWav::Original
        }
    }
}

pub(crate) fn prepare_wav(original: &[u8]) -> PreparedWav {
    prepare_wav_with_inference(original, speech_probabilities)
}

#[cfg(test)]
mod tests {
    use super::*;
    use hound::{SampleFormat, WavSpec, WavWriter};
    use std::f64::consts::PI;
    use tract_onnx::tract_core::ops::logic::IfThenElse;

    const SPEECH_FIXTURE: &[u8] = include_bytes!("../../tests/fixtures/vad/speech_padded.wav");
    const NOISE_FIXTURE: &[u8] = include_bytes!("../../tests/fixtures/vad/noise.wav");
    const SPEECH_PROBABILITIES: &str =
        include_str!("../../tests/fixtures/vad/speech_padded.probs.json");

    fn encode_fixture(samples: &[i16], sample_rate: u32, channels: u16) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = WavWriter::new(
                &mut cursor,
                WavSpec {
                    channels,
                    sample_rate,
                    bits_per_sample: 16,
                    sample_format: SampleFormat::Int,
                },
            )
            .expect("test WAV writer");
            for &sample in samples {
                writer.write_sample(sample).expect("test WAV sample");
            }
            writer.finalize().expect("test WAV finalization");
        }
        cursor.into_inner()
    }

    #[test]
    fn optimized_model_has_no_unexpanded_if_then_else() {
        let plan = model().expect("Silero VAD model loads");
        let operators: Vec<_> = plan
            .model()
            .nodes()
            .iter()
            .filter(|node| node.op_is::<IfThenElse>())
            .map(|node| node.name.as_str())
            .collect();
        assert!(
            operators.is_empty(),
            "optimized model retained IfThenElse operators: {operators:?}"
        );
    }

    #[test]
    fn speech_probabilities_match_silero_golden_fixture() {
        let (samples, rate, channels) =
            decode_wav_to_mono(SPEECH_FIXTURE).expect("fixture decodes");
        assert_eq!(rate, SAMPLE_RATE);
        assert_eq!(channels, 1);
        let actual = speech_probabilities(&samples).expect("fixture inference");
        let expected: Vec<f32> =
            serde_json::from_str(SPEECH_PROBABILITIES).expect("golden probabilities");
        assert_eq!(actual.len(), expected.len());
        let max_error = actual
            .iter()
            .zip(&expected)
            .map(|(actual, expected)| (actual - expected).abs())
            .fold(0.0_f32, f32::max);
        assert!(
            max_error < 2.0e-4,
            "Silero probability drift: max error {max_error}"
        );
    }

    #[test]
    fn real_noise_fixture_has_no_speech_segments() {
        assert!(matches!(prepare_wav(NOISE_FIXTURE), PreparedWav::Silence));
    }

    #[test]
    fn real_speech_fixture_is_trimmed_to_mono_16khz() {
        let PreparedWav::Trimmed(prepared) = prepare_wav(SPEECH_FIXTURE) else {
            panic!("speech fixture must be trimmed");
        };
        assert!(prepared.len() < SPEECH_FIXTURE.len());
        let reader = hound::WavReader::new(Cursor::new(&prepared)).expect("trimmed WAV parses");
        assert_eq!(reader.spec().channels, 1);
        assert_eq!(reader.spec().sample_rate, SAMPLE_RATE);
        assert_eq!(reader.spec().bits_per_sample, 16);
        assert!(reader.duration() >= 16_000);
    }

    #[test]
    fn segmentation_uses_hysteresis_merges_then_drops_short_segments() {
        let chunks = 100;
        let mut probabilities = vec![0.1; chunks];
        probabilities[2] = 0.6;
        probabilities[3] = 0.4;
        probabilities[4] = 0.1;
        probabilities[5..12].fill(0.7);
        probabilities[12] = 0.2;
        assert_eq!(
            speech_segments(&probabilities),
            vec![(2 * CHUNK_SAMPLES as u32, 12 * CHUNK_SAMPLES as u32)]
        );
        assert!(speech_segments(&[0.6, 0.5]).is_empty());
    }

    #[test]
    fn trim_adds_padding_and_exact_300ms_seams() {
        let samples: Vec<i16> = (0..60_000).map(|index| (index % 100) as i16).collect();
        let segments = [(10_000, 20_000), (40_000, 50_000)];
        let trimmed = trim(&samples, &segments).expect("trim succeeds");
        assert_eq!(trimmed.len(), 2 * 26_000 + SEAM_SILENCE_SAMPLES);
        let seam_start = 26_000;
        assert_eq!(
            &trimmed[seam_start..seam_start + SEAM_SILENCE_SAMPLES],
            &[0; SEAM_SILENCE_SAMPLES]
        );
        assert_eq!(trimmed[0], samples[2_000]);
        assert_eq!(trimmed[seam_start + SEAM_SILENCE_SAMPLES], samples[32_000]);
    }

    #[test]
    fn close_segments_never_make_prepared_wav_longer_than_untrimmed_16khz() {
        let samples = vec![7_000_i16; 80 * CHUNK_SAMPLES];
        let original = encode_fixture(&samples, SAMPLE_RATE, 1);
        let mut probabilities = vec![0.1_f32; 80];
        probabilities[16..24].fill(0.9);
        probabilities[56..64].fill(0.9);
        let segments = speech_segments(&probabilities);

        assert_eq!(
            segments,
            vec![
                (16 * CHUNK_SAMPLES as u32, 24 * CHUNK_SAMPLES as u32),
                (56 * CHUNK_SAMPLES as u32, 64 * CHUNK_SAMPLES as u32),
            ]
        );
        assert_eq!(
            segments[1].0 as usize - segments[0].1 as usize,
            1_024 * SAMPLE_RATE as usize / 1_000
        );
        assert!(
            trimmed_sample_count(samples.len(), &segments).expect("trim length") > samples.len()
        );

        assert!(matches!(
            prepare_wav_with_inference(&original, |_| Ok(probabilities)),
            PreparedWav::Original
        ));
    }

    #[test]
    fn no_gain_trim_resamples_original_rate_without_extra_sample_expansion() {
        let source = vec![7_000_i16; 3 * 80 * CHUNK_SAMPLES];
        let original_48k = encode_fixture(&source, 48_000, 1);
        let mut probabilities = vec![0.1_f32; 80];
        probabilities[16..24].fill(0.9);
        probabilities[56..64].fill(0.9);

        let PreparedWav::Trimmed(resampled_untrimmed) =
            prepare_wav_with_inference(&original_48k, |samples| {
                assert_eq!(samples.len(), 80 * CHUNK_SAMPLES);
                Ok(probabilities)
            })
        else {
            panic!("48 kHz no-gain fallback must emit the 16 kHz untrimmed audio");
        };
        let reader =
            hound::WavReader::new(Cursor::new(&resampled_untrimmed)).expect("resampled WAV parses");
        assert_eq!(reader.spec().sample_rate, SAMPLE_RATE);
        assert_eq!(reader.spec().channels, 1);
        assert_eq!(reader.duration(), (80 * CHUNK_SAMPLES) as u32);
        assert_eq!(
            resampled_untrimmed.len(),
            44 + 80 * CHUNK_SAMPLES * std::mem::size_of::<i16>()
        );
    }

    #[test]
    fn resamples_48khz_and_44100hz_to_expected_lengths() {
        for input_rate in [48_000, 44_100] {
            let samples = vec![8_000; input_rate as usize];
            let output = resample_to_16k(&samples, input_rate).expect("resampling succeeds");
            assert_eq!(output.len(), SAMPLE_RATE as usize);
            let interior = &output[64..output.len() - 64];
            let max_error = interior
                .iter()
                .map(|sample| (i32::from(*sample) - 8_000).abs())
                .max()
                .unwrap_or_default();
            assert!(max_error <= 3, "rate={input_rate}, max error={max_error}");
        }
    }

    #[test]
    fn resampler_rejects_above_cutoff_alias_energy() {
        let input_rate = 48_000;
        let source: Vec<i16> = (0..input_rate as usize)
            .map(|index| {
                (i16::MAX as f64 * (2.0 * PI * 10_000.0 * index as f64 / input_rate as f64).sin())
                    as i16
            })
            .collect();
        let source_rms = (source.iter().map(|v| f64::from(*v).powi(2)).sum::<f64>()
            / source.len() as f64)
            .sqrt();
        let output = resample_to_16k(&source, input_rate).expect("resampling succeeds");
        let output_rms = (output
            .iter()
            .skip(64)
            .take(output.len().saturating_sub(128))
            .map(|v| f64::from(*v).powi(2))
            .sum::<f64>()
            / output.len().saturating_sub(128) as f64)
            .sqrt();
        assert!(
            output_rms < source_rms * 0.05,
            "10kHz alias energy remained: source={source_rms}, output={output_rms}"
        );
    }

    #[test]
    fn stereo_wav_is_downmixed_and_resampled() {
        let frames = 48_000;
        let mut interleaved = Vec::with_capacity(frames * 2);
        for _ in 0..frames {
            interleaved.extend_from_slice(&[2_000, 4_000]);
        }
        let wav = encode_fixture(&interleaved, 48_000, 2);
        let (samples, is_original_16k_mono) =
            decode_prepare_inputs(&wav).expect("stereo WAV prepares");
        assert_eq!(samples.len(), SAMPLE_RATE as usize);
        assert!(!is_original_16k_mono);
        assert_eq!(samples[1_000], 3_000);
    }

    #[test]
    fn invalid_wav_fails_open_to_original_bytes() {
        let original = b"not a wav";
        assert!(matches!(prepare_wav(original), PreparedWav::Original));
    }

    #[test]
    fn inference_error_fails_open_to_original_bytes() {
        let original = encode_fixture(&[0; 1_024], SAMPLE_RATE, 1);
        let prepared =
            prepare_wav_with_inference(
                &original,
                |_| Err("injected inference failure".to_string()),
            );
        assert!(matches!(prepared, PreparedWav::Original));
    }

    #[test]
    fn raw_audio_ceiling_is_inclusive() {
        assert!(within_raw_audio_ceiling(MAX_VAD_RAW_AUDIO_BYTES));
        assert!(!within_raw_audio_ceiling(MAX_VAD_RAW_AUDIO_BYTES + 1));
    }
}
