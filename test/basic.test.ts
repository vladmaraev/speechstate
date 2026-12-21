import { createActor, createMachine, waitFor } from "xstate";
import { describe, test, expect } from "vitest";
import { speechstate } from "../src/speechstate";
import { getView } from "./helpers";

const env = (import.meta as any).env || {};
const voiceLive = {
  endpoint: env.VITE_VOICE_LIVE_ENDPOINT,
  tokenUrl: env.VITE_VOICE_LIVE_TOKEN_URL,
  model: env.VITE_VOICE_LIVE_MODEL,
};
const hasVoiceLiveConfig = !!voiceLive.endpoint && !!voiceLive.tokenUrl;
const runVoiceLiveE2E =
  hasVoiceLiveConfig && env.VITE_VOICE_LIVE_E2E === "true";

describe("Basic initialisation tests", () => {
  test("Fail initialization when Voice Live settings are not provided.", async () => {
    const testMachine = createMachine({
      context: ({ spawn }) => {
        return {
          ssRef: spawn(speechstate, {
            input: {
              bargeIn: false,
            },
          }),
        };
      },
    });

    const actor = createActor(testMachine).start();
    actor.getSnapshot().context.ssRef.send({ type: "PREPARE" });
    const snapshot = await waitFor(
      actor.getSnapshot().context.ssRef,
      (snapshot) => {
        return getView(snapshot) === "error";
      },
      {
        timeout: 2000 /** allowed time to transition to the expected state */,
      },
    );
    expect(snapshot).toBeTruthy();
  });

  test.skipIf(!runVoiceLiveE2E)("Connect to Voice Live and reach Ready state.", async () => {
    const testMachine = createMachine({
      context: ({ spawn }) => {
        return {
          ssRef: spawn(speechstate, {
            input: {
              bargeIn: false,
              voiceLive,
            },
          }),
        };
      },
    });

    const actor = createActor(testMachine).start();
    actor.getSnapshot().context.ssRef.send({ type: "PREPARE" });
    const snapshot = await waitFor(
      actor.getSnapshot().context.ssRef,
      (snapshot) => {
        return getView(snapshot) === "idle";
      },
      {
        timeout: 3000 /** allowed time to transition to the expected state */,
      },
    );
    expect(snapshot).toBeTruthy();
  });
});
