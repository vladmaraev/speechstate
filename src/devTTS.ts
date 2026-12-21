import { createActor, waitFor, setup } from "xstate";
import { ttsMachine } from "./ttsLive";

const voiceLiveEnv = (import.meta as any).env || {};

const ttsManager = setup({}).createMachine({
  context: ({ spawn }) => {
    return {
      ttsRef: spawn(ttsMachine, {
        input: {
          audioContext: new AudioContext(),
          azureAuthorizationToken: "",
          azureRegion: "",
          voiceLive: {
            endpoint: voiceLiveEnv.VITE_VOICE_LIVE_ENDPOINT,
            tokenUrl: voiceLiveEnv.VITE_VOICE_LIVE_TOKEN_URL,
            model: voiceLiveEnv.VITE_VOICE_LIVE_MODEL,
          },
          locale: "en-US",
          ttsDefaultVoice: "en-US-EmmaMultilingualNeural",
        },
      }),
    };
  },
});

const actor = createActor(ttsManager);
actor.start();

const readyTTS = await waitFor(
  actor.getSnapshot().context.ttsRef,
  (snapshot) => {
    return snapshot.matches("Ready");
  },
);

console.log("READY!!!", readyTTS);
actor.getSnapshot().context.ttsRef.send({
  type: "SPEAK",
  value: {
    utterance: "Hello, I speak with a default voice.",
    audioURL:
      "https://mdn.github.io/webaudio-examples/decode-audio-data/promise/viper.mp3",
  },
});

(window as any).ttsService = actor;
