# Voice input

Press the microphone or `mod+shift+d` on web or desktop. **Stop** lets you review the draft. **Send** finishes and submits immediately. Escape discards. Browser recording needs HTTPS or localhost. Use desktop for remote HTTP hosts.

## Choose where audio goes

Open **Settings → Voice → Transcribe with** (**Transcribe on** on mobile).

- **On device**. Mobile defaults to local recognition on iOS 26+ or Android 12+ with compatible Google speech services. Keep Android open. macOS 26+ desktop also offers Apple Speech.
- **Connected environment**. Select the machine and download a model there. The host discards audio after transcription and won't silently switch hosts. M4A needs FFmpeg on the host's `PATH`.
- **Cloud**. Configure a key or [secret](./secrets.md) on the environment. It forwards audio to OpenAI, Grok, OpenRouter or ElevenLabs.

**Clean up transcripts** sends the transcript and surrounding draft to a [text generation model](./text-generation.md), even after local dictation. Leave it off to avoid that extra request.

## Send a recording

Enable **Raw audio** for compatible models. Recordings can upload as soon as attached, skip transcription and remain in sent messages. Other models still dictate. Codex needs a CLI connection for audio. [Antigravity](./providers-antigravity.md#skills-and-attachments) allows 20 MiB per audio file. Audio-capable ACP agents receive up to 10 MiB of WAV per message.

## Troubleshooting

Under **Settings → Voice → Advanced**, use **Test microphone** for local playback, check microphone priority and choose **Models → Use model** after downloading. Add unusual terms to your dictionary. To hide the microphone turn off both transcription and raw audio, or disable **Enable dictation** on mobile.

## Voice mode

On an iPhone running your own build of T3 Code, open a thread and tap the waveform button beside dictation. Speak naturally. A short pause sends your message, or tap the up arrow to send now. The app reads a short reply aloud and keeps the full answer, including code and details, in the thread.

- **Interrupt**: Tap pause to stop speech, or the X to discard a recording.
- **Auto-mute** (on by default): The microphone mutes while the agent works and opens briefly after the reply. Tap the microphone to mute or unmute it yourself, or change **Auto-mute** in **Settings → Voice**. Respond to approvals and questions on screen.
- **End**: Tap the stop button. Leaving the thread or putting the app in the background also ends the session.
- **Files and sheets**: When you open a file or attachment, the edge controls let you mute the microphone or end the session. In sheets such as the thread queue, the app mutes the microphone and stays silent. Messages you finished before opening the sheet still send; a recording in progress is discarded. Back in the thread, tap the microphone to listen again.
