import { createActor, setup } from "xstate";
import { describe, test, expect, beforeEach } from "vitest";

import { speechstate } from "../src/speechstate";
import { waitForView, pause, loginOrdWizardForVoiceLiveE2E } from "./helpers";

const env = (import.meta as any).env || {};
const voiceLive = {
  endpoint: env.VITE_VOICE_LIVE_ENDPOINT,
  tokenUrl: env.VITE_VOICE_LIVE_TOKEN_URL,
  model: env.VITE_VOICE_LIVE_MODEL,
};
const hasVoiceLiveConfig = !!voiceLive.endpoint && !!voiceLive.tokenUrl;
const runVoiceLiveE2E =
  hasVoiceLiveConfig && env.VITE_VOICE_LIVE_E2E === "true";

if (runVoiceLiveE2E) {
  describe("Synthesis test", async () => {
    await loginOrdWizardForVoiceLiveE2E(
      env.VITE_VOICE_LIVE_TEST_EMAIL,
      env.VITE_VOICE_LIVE_TEST_PASSWORD,
    );

    const testMachine = setup({}).createMachine({
      context: ({ spawn }) => {
        return {
          ssRef: spawn(speechstate, {
            input: {
              ttsDefaultFiller: "um,",
              ttsDefaultFillerDelay: 2000,
              voiceLive,
            },
          } as any),
        };
      },
    });
    const actor = createActor(testMachine).start();
    actor.getSnapshot().context.ssRef.send({ type: "PREPARE" });

    await waitForView(actor, "idle", 5000);
    actor
      .getSnapshot()
      .context.ssRef.getSnapshot()
      .context.ttsRef.subscribe((snapshot: any) =>
        console.debug("[test.TTS state]", snapshot.value),
      );

    beforeEach(async () => {
      await waitForView(actor, "idle", 20_000);
    });

    test("synthesise", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: { utterance: "Hello, I speak with a default voice." },
      });
      const snapshot = await waitForView(actor, "speaking", 500);
      expect(snapshot).toBeTruthy();
    });

    test("synthesise with voice setting", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: {
          utterance: "Hello! I am Emma.",
          voice: "en-US-EmmaMultilingualNeural",
        },
      });
      const snapshot = await waitForView(actor, "speaking", 500);
      expect(snapshot).toBeTruthy();
    });

    test("synthesise with voice and locale setting", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: {
          utterance: "Bonjour !  Je suis Henri.",
          voice: "fr-FR-HenriNeural",
          locale: "fr-FR",
        },
      });
      const snapshot = await waitForView(actor, "speaking", 500);
      expect(snapshot).toBeTruthy();
    });

    test("synthesise, pause, speak again", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: {
          utterance:
            "Hello there, my dear friend! I have a longer story to tell you today. Imagine we are walking together through a quiet forest just after the rain. The leaves are shining, the path is soft beneath our feet, and somewhere nearby a small stream is running over smooth stones. We take our time, notice the birds in the branches, and talk about all the things we hope to do this week. There is no need to hurry, because we have plenty of time to enjoy the walk.",
        },
      });
      await waitForView(actor, "speaking", 500);
      await pause(2000);
      actor.getSnapshot().context.ssRef.send({ type: "CONTROL" });
      await waitForView(actor, "speaking-paused", 3000);
      await pause(3000);
      actor.getSnapshot().context.ssRef.send({ type: "CONTROL" });
      const snapshot = await waitForView(actor, "idle", 20_000);
      expect(snapshot).toBeTruthy();
    }, 30_000);

    test("synthesise from stream", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: { utterance: "", stream: "http://localhost:3000/sse/1" },
      });
      const snapshot = await waitForView(actor, "speaking", 1000);
      expect(snapshot).toBeTruthy();
    });

    test("synthesise from stream; different filler and timeout", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: {
          utterance: "",
          stream: "http://localhost:3000/sse/1",
          fillerDelay: 1_000,
        },
      });
      const snapshot = await waitForView(actor, "speaking", 1000);
      expect(snapshot).toBeTruthy();
    });

    test("synthesise from stream; stop and restart on CONTROL", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: { utterance: "", stream: "http://localhost:3000/sse/1" },
      });
      await waitForView(actor, "speaking", 1000);
      await pause(1000);
      actor.getSnapshot().context.ssRef.send({ type: "CONTROL" });
      await waitForView(actor, "speaking-paused", 3000);
      await pause(3000);
      actor.getSnapshot().context.ssRef.send({ type: "CONTROL" });
      const snapshot = await waitForView(actor, "speaking", 1000);
      expect(snapshot).toBeTruthy();
    });

    test("synthesise from stream with voice switch", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: { utterance: "", stream: "http://localhost:3000/sse/2" },
      });
      const snapshot = await waitForView(actor, "speaking", 1000);
      expect(snapshot).toBeTruthy();
    });

    test("play audio, stop and restart on CONTROL", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: {
          utterance: "Imagine that I am playing some hard rock!",
          audioURL: "http://localhost:3000/audio/test.mp3",
        },
      });
      await waitForView(actor, "speaking", 2000);
      await pause(1000);
      actor.getSnapshot().context.ssRef.send({ type: "CONTROL" });
      await waitForView(actor, "speaking-paused", 3000);
      await pause(1000);
      actor.getSnapshot().context.ssRef.send({ type: "CONTROL" });
      const snapshot = await waitForView(actor, "speaking", 2000);
      expect(snapshot).toBeTruthy();
    });

    test("Fallback to TTS if audio is not available", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: {
          utterance: "Imagine that I am playing some hard rock!",
          audioURL: "http://localhost:3000/audio/broken.mp3",
        },
      });
      const snapshot = await waitForView(actor, "speaking", 2000);
      expect(snapshot).toBeTruthy();
    });

    test("synthesise from stream, use cache", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: {
          utterance: "",
          stream: "http://localhost:3000/sse/1",
          cache: "https://tala-tts-service.azurewebsites.net/api/",
        },
      });
      const snapshot = await waitForView(actor, "speaking", 2000);
      expect(snapshot).toBeTruthy();
    });

    test("synthesise from stream, use cache; stop and restart on CONTROL", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: {
          utterance: "",
          stream: "http://localhost:3000/sse/1",
          cache: "https://tala-tts-service.azurewebsites.net/api/",
        },
      });
      await waitForView(actor, "speaking", 1000);
      await pause(1000);
      actor.getSnapshot().context.ssRef.send({ type: "CONTROL" });
      await waitForView(actor, "speaking-paused", 1000);
      await pause(3000);
      actor.getSnapshot().context.ssRef.send({ type: "CONTROL" });
      const snapshot = await waitForView(actor, "speaking", 1000);
      expect(snapshot).toBeTruthy();
    });

    test("synthesise from stream, only STREAMING_DONE is sent, cache is OFF", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: { utterance: "", stream: "http://localhost:3000/sse/onlydone" },
      });
      await pause(2000);
      const snapshot = actor.getSnapshot().context.ssRef.getSnapshot();
      expect(
        snapshot.matches({ Active: { AsrTtsManager: { Ready: "Idle" } } }),
      ).toBeTruthy();
    });

    test("synthesise from stream, empty chunk and STREAMING_DONE are sent, cache is OFF", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: { utterance: "", stream: "http://localhost:3000/sse/emptydone" },
      });
      await pause(2000);
      const snapshot = actor.getSnapshot().context.ssRef.getSnapshot();
      expect(
        snapshot.matches({ Active: { AsrTtsManager: { Ready: "Idle" } } }),
      ).toBeTruthy();
    });

    test("synthesise from stream, only STREAMING_DONE is sent, cache is ON", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: {
          utterance: "",
          stream: "http://localhost:3000/sse/onlydone",
          cache: "https://tala-tts-service.azurewebsites.net/api/",
        },
      });
      await pause(2000);
      const snapshot = actor.getSnapshot().context.ssRef.getSnapshot();
      expect(
        snapshot.matches({ Active: { AsrTtsManager: { Ready: "Idle" } } }),
      ).toBeTruthy();
    });

    test("synthesise from stream, go to idle state after timeout", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: { utterance: "", stream: "http://localhost:3000/sse/noend" },
      });
      await waitForView(actor, "speaking", 1000);
      const snapshot = await waitForView(actor, "idle", 15_000);
      expect(snapshot).toBeTruthy();
    });

    test("synthesise from faulty stream", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: { utterance: "", stream: "http://localhost:3000/faulty-sse" },
      });
      const snapshot = await waitForView(actor, "speaking", 5000);
      expect(snapshot).toBeTruthy();
    });

    /**
     * BARGE-IN
     */

    test("barge-in: synthesise", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: {
          utterance: "Hello! You can interrupt me whenever you like.",
          voice: "en-US-EmmaMultilingualNeural",
          bargeIn: { noInputTimeout: 5000, completeTimeout: 5000 },
        },
      });
      const snapshot = await waitForView(actor, "listening", 5000);
      expect(snapshot).toBeTruthy();
    });

    test.only("barge-in: synthesise, pause, speak again", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: {
          utterance:
            "Hello there, my dear friend! I have a longer story to tell you today. Imagine we are walking together through a quiet forest just after the rain. The leaves are shining, the path is soft beneath our feet, and somewhere nearby a small stream is running over smooth stones. We take our time, notice the birds in the branches, and talk about all the things we hope to do this week. There is no need to hurry, because we have plenty of time to enjoy the walk.",
          bargeIn: { noInputTimeout: 15_000, completeTimeout: 5000 },
        },
      });
      await waitForView(actor, "speaking", 500);
      await pause(2000);
      actor.getSnapshot().context.ssRef.send({ type: "CONTROL" });
      await waitForView(actor, "speaking-paused", 3000);
      await pause(1000);
      actor.getSnapshot().context.ssRef.send({ type: "CONTROL" });
      const snapshot = await waitForView(actor, "recognising", 5000);
      expect(snapshot).toBeTruthy();
    }, 30_000);

    test("barge-in: synthesise from stream", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: {
          utterance: "",
          voice: "en-US-EmmaMultilingualNeural",
          stream: "http://localhost:3000/sse/1",
          bargeIn: { noInputTimeout: 5000, completeTimeout: 1000 },
        },
      });
      const snapshot = await waitForView(actor, "listening", 5000);
      expect(snapshot).toBeTruthy();
    });

    test("barge-in: synthesise from stream, use cache", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: {
          utterance: "",
          stream: "http://localhost:3000/sse/3",
          cache: "https://tala-tts-service.azurewebsites.net/api/",
          bargeIn: { noInputTimeout: 5000, completeTimeout: 1000 },
        },
      });
      const snapshot = await waitForView(actor, "speaking", 5000);
      expect(snapshot).toBeTruthy();
    });

    /**
     * --
     */

    test("synthesis of an empty string -> jump to recognition", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: {
          utterance: "",
          voice: "en-US-EmmaMultilingualNeural",
          bargeIn: { noInputTimeout: 5000, completeTimeout: 5000 },
        },
      });
      const snapshot = await waitForView(actor, "listening", 5000);
      expect(snapshot).toBeTruthy();
    });

    /** just for the reference (tests couldn't be run on mobile Safari) */
    test.skip("synthesise in chain, fails on mobile safari", async () => {
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: { utterance: "Hello." },
      });
      await waitForView(actor, "speaking", 500);
      await waitForView(actor, "idle", 5000);
      actor.getSnapshot().context.ssRef.send({
        type: "SPEAK",
        value: { utterance: "And hello!" },
      });
      const snapshot = await waitForView(actor, "speaking", 500);
      expect(snapshot).toBeTruthy();
    });
  });
} else {
  describe.skip("Synthesis test (Voice Live E2E disabled)", () => {});
}
