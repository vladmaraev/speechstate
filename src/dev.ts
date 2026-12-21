import { createActor, createMachine } from "xstate";

import { speechstate } from "./speechstate";
import { Settings } from "./types";
import { createBrowserInspector } from "@statelyai/inspect";

const inspector = createBrowserInspector();

const voiceLiveEnv = (import.meta as any).env || {};

const settings: Settings = {
  bargeIn: false,
  voiceLive: {
    endpoint: voiceLiveEnv.VITE_VOICE_LIVE_ENDPOINT,
    tokenUrl: voiceLiveEnv.VITE_VOICE_LIVE_TOKEN_URL,
    model: voiceLiveEnv.VITE_VOICE_LIVE_MODEL,
  },
  asrDefaultCompleteTimeout: 0,
  asrDefaultNoInputTimeout: 5000,
  locale: "en-US",
  ttsDefaultVoice: "en-US-DavisNeural",
};

const speechMachine = createMachine({
  context: ({ spawn }) => {
    return { ssRef: spawn(speechstate, { input: settings }) };
  },
  initial: "Main",
  states: {
    Main: { on: { CLICK: "UtteranceOne" } },
    UtteranceOne: {
      entry: ({ context }) =>
        context.ssRef.send({
          type: "SPEAK",
          value: {
            utterance: `Hi`,
            voice: "en-US-AvaNeural",
            visemes: true,
          },
        }),
      on: { SPEAK_COMPLETE: "Listening" },
    },
    Listening: {
      entry: ({ context }) =>
        context.ssRef.send({
          type: "LISTEN",
        }),
      on: { LISTEN_COMPLETE: "UtteranceTwo" },
    },
    UtteranceTwo: {
      entry: ({ context }) =>
        context.ssRef.send({
          type: "SPEAK",
          value: {
            utterance: "And hello",
          },
        }),
    },
  },
});

export const speechState = createActor(speechMachine, {
  inspect: inspector.inspect,
});

speechState.start();
speechState.getSnapshot().context.ssRef.send({ type: "PREPARE" });

(window as any).speechService = speechState;

document.getElementById("app").addEventListener("click", function (event) {
  speechState.send({ type: "CLICK" });
});
