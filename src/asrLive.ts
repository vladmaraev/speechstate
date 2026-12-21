import {
  setup,
  sendParent,
  assign,
  fromCallback,
  fromPromise,
  raise,
  cancel,
  sendTo,
} from "xstate";

import type {
  ASRContext,
  ASREvent,
  ASRInit,
  ASRPonyfillInput,
  Hypothesis,
  AzureLanguageCredentials,
  VoiceLiveSettings,
} from "./types";

import { openVoiceLiveRTCSession } from "./voiceLive";

export interface VoiceLiveASRActorInput extends ASRPonyfillInput {
  voiceLive?: VoiceLiveSettings;
}

export const asrMachine = setup({
  types: {
    context: {} as ASRContext,
    events: {} as ASREvent,
    input: {} as ASRInit,
  },
  delays: {
    noinputTimeout: ({ context }) =>
      (context.params || {}).noInputTimeout ?? context.asrDefaultNoInputTimeout,
  },
  actions: {
    raise_noinput_after_timeout: raise(
      { type: "NOINPUT" },
      {
        delay: "noinputTimeout",
        id: "timeout",
      },
    ),
    cancel_noinput_timeout: cancel("timeout"),
  },
  guards: {
    nlu_is_activated: ({ context }) => {
      const nlu = context.params?.nlu;
      if (nlu) {
        if (typeof nlu === "object") {
          return true;
        } else if (context.azureLanguageCredentials) {
          return true;
        }
      }
      return false;
    },
  },
  actors: {
    voiceLiveRecognizer: fromCallback<null, VoiceLiveASRActorInput>(
      ({ sendBack, input, receive }) => {
        let session: Awaited<ReturnType<typeof openVoiceLiveRTCSession>> | undefined;
        let subscription: { close(): void } | undefined;
        let closed = false;
        let sentListenComplete = false;

        const close = async (notify: boolean) => {
          if (closed) return;
          closed = true;
          subscription?.close();
          try {
            await session?.dispose();
          } catch (error) {
            console.error("[ASR Live] failed to close session", error);
          }
          if (notify && !sentListenComplete) {
            sentListenComplete = true;
            sendBack({ type: "LISTEN_COMPLETE" });
          }
        };

        receive((event: { type: "STOP" }) => {
          if (event.type === "STOP") {
            console.debug("[asrLive.callback] Receiving STOP");
            void close(true);
          }
        });

        void (async () => {
          try {
            session = await openVoiceLiveRTCSession({
              settings: input.voiceLive,
              microphone: true,
              session: {
                modalities: ["text"],
                input_audio_transcription: {
                  model: input.voiceLive?.transcriptionModel || "whisper-1",
                  language: input.locale,
                  phrase_list: input.hints,
                },
                turn_detection: {
                  type: "server_vad",
                  threshold: 0.5,
                  prefix_padding_ms: 300,
                  silence_duration_ms: 500,
                  create_response: false,
                  interrupt_response: false,
                },
              },
            });
            if (closed) {
              await session.dispose();
              return;
            }
            subscription = session.subscribe((event) => {
              if (closed) return;
              if (event.type === "input_audio_buffer.speech_started") {
                sendBack({ type: "STARTSPEECH" });
                return;
              }
              if (
                event.type ===
                "conversation.item.input_audio_transcription.completed"
              ) {
                session?.stopMicrophone();
                const utterance =
                  typeof event.transcript === "string"
                    ? event.transcript.trim().replace(/\.$/, "")
                    : "";
                if (utterance) {
                  const result: Hypothesis[] = [{ utterance, confidence: 0 }];
                  sendBack({ type: "RESULT", value: result });
                  console.debug("[ASR Live] RESULT", result);
                } else {
                  sendBack({ type: "NOINPUT" });
                }
                return;
              }
              if (
                event.type ===
                "conversation.item.input_audio_transcription.failed"
              ) {
                console.error("[ASR Live] transcription failed", event);
                sendBack({ type: "ERROR" });
                return;
              }
              if (event.type === "error" || event.type === "rtc.call.error") {
                console.error("[ASR Live] session error", event.error ?? event);
                sendBack({ type: "ERROR" });
              }
            });
            if (!closed) sendBack({ type: "STARTED" });
          } catch (error) {
            console.error("[ASR Live] failed to start", error);
            if (!closed) sendBack({ type: "ERROR" });
          }
        })();

        return () => {
          void close(false);
        };
      },
    ),
    nluPromise: fromPromise<
      any,
      AzureLanguageCredentials & { query: string; locale: string }
    >(async ({ input }) => {
      const response = await fetch(
        new Request(input.endpoint, {
          method: "POST",
          headers: {
            "Ocp-Apim-Subscription-Key": input.key,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            kind: "Conversation",
            analysisInput: {
              conversationItem: {
                id: "PARTICIPANT_ID_HERE",
                text: input.query,
                modality: "text",
                language: input.locale,
                participantId: "PARTICIPANT_ID_HERE",
              },
            },
            parameters: {
              projectName: input.projectName,
              verbose: true,
              deploymentName: input.deploymentName,
              stringIndexType: "TextElement_V8",
            },
          }),
        }),
      );
      return response.json();
    }),
  },
}).createMachine({
  id: "asr",
  context: ({ input }) => ({
    azureAuthorizationToken: input.azureAuthorizationToken,
    asrDefaultCompleteTimeout: input.asrDefaultCompleteTimeout || 0,
    asrDefaultNoInputTimeout: input.asrDefaultNoInputTimeout || 5000,
    locale: input.locale || "en-US",
    audioContext: input.audioContext,
    azureRegion: input.azureRegion,
    voiceLive: input.voiceLive,
    azureLanguageCredentials: input.azureLanguageCredentials,
    speechRecognitionEndpointId: input.speechRecognitionEndpointId,
  }),
  initial: "Ready",
  on: {
    NEW_TOKEN: {
      actions: assign(({ event }) => {
        return { azureAuthorizationToken: event.value };
      }),
    },
    UPDATE_ASR_PARAMETERS: {
      actions: [
        ({ event }) =>
          console.debug("[ASR] UPDATE_ASR_PARAMETERS", event.value),
        assign(({ event }) => ({
          params: event.value,
        })),
      ],
    },
  },
  states: {
    Fail: {},
    Ready: {
      entry: sendParent({ type: "ASR_READY" }),
      on: {
        START: {
          target: "Recognising",
          actions: assign(({ event }) => ({
            params: event.value,
          })),
        },
      },
    },
    Recognising: {
      onDone: "Ready",
      invoke: {
        id: "asr",
        src: "voiceLiveRecognizer",
        input: ({ context }) => ({
          azureRegion: context.azureRegion,
          audioContext: context.audioContext,
          azureAuthorizationToken: context.azureAuthorizationToken,
          locale: (context.params || {}).locale || context.locale,
          speechRecognitionEndpointId: context.speechRecognitionEndpointId,
          voiceLive: context.voiceLive,
          completeTimeout:
            (context.params || {}).completeTimeout ||
            context.asrDefaultCompleteTimeout,
          hints: (context.params || {}).hints,
        }),
      },
      on: {
        FINAL_RESULT: [
          {
            target: ".NLURequest",
            guard: { type: "nlu_is_activated" },
          },
          {
            target: ".WaitToStop",
            actions: [
              () => console.debug("[ASR] RECOGNISED"),
              sendParent(({ context }) => ({
                type: "RECOGNISED",
                value: context.result,
              })),
            ],
          },
        ],
        RESULT: {
          actions: [
            assign({
              result: ({ event }) => event.value,
            }),
            cancel("completeTimeout"),
          ],
          target: ".InterimResult",
        },
        STOP: {
          target: ".WaitToStop",
        },
        CONTROL: {
          target: ".Pausing",
        },
        NOINPUT: {
          actions: sendParent({ type: "ASR_NOINPUT" }),
          target: ".WaitToStop",
        },
        ERROR: {
          actions: [
            () => console.error("[ASR Live] recognition failed"),
            sendParent({ type: "ASR_NOINPUT" }),
          ],
          target: ".WaitToStop",
        },
      },
      initial: "WaitForRecogniser",
      states: {
        WaitForRecogniser: {
          on: {
            STARTED: {
              target: "NoInput",
              actions: [
                () => console.debug("[ASR] STARTED"),
                sendParent({ type: "ASR_STARTED" }),
              ],
            },
          },
        },
        NoInput: {
          initial: "Wait",
          on: {
            STARTSPEECH: {
              target: "InProgress",
              actions: [
                sendParent({ type: "STARTSPEECH" }),
                cancel("completeTimeout"),
              ],
            },
          },
          exit: { type: "cancel_noinput_timeout" },
          states: {
            /*
             * Wait until system stops speaking (in barge-in mode)
             */
            Wait: {
              on: { START_NOINPUT_TIMEOUT: "ApplyNoInputTimeout" },
            },
            ApplyNoInputTimeout: {
              entry: [
                ({ context }) =>
                  console.debug(
                    "[ASR] START_NOINPUT_TIMEOUT",
                    context.params?.noInputTimeout ??
                      context.asrDefaultNoInputTimeout,
                  ),
                { type: "raise_noinput_after_timeout" },
              ],
            },
          },
        },
        InProgress: {
          entry: () => console.debug("[ASR] in progress"),
        },
        InterimResult: {
          entry: [
            ({ context }) =>
              console.debug(
                "RECOGNISED will be sent in (ms)",
                (context.params || {}).completeTimeout ||
                  context.asrDefaultCompleteTimeout,
              ),
            raise(
              { type: "FINAL_RESULT" },
              {
                delay: ({ context }) =>
                  (context.params || {}).completeTimeout ||
                  context.asrDefaultCompleteTimeout,
                id: "completeTimeout",
              },
            ),
          ],
        },
        WaitToStop: {
          entry: sendTo("asr", { type: "STOP" }),
          on: {
            LISTEN_COMPLETE: {
              actions: sendParent({ type: "LISTEN_COMPLETE" }),
              target: "Stopped",
            },
          },
        },
        Pausing: {
          onDone: "#asr.Recognising",
          initial: "WaitToPause",
          states: {
            WaitToPause: {
              entry: sendTo("asr", { type: "STOP" }),
              on: {
                LISTEN_COMPLETE: {
                  target: "Paused",
                },
              },
            },
            Paused: {
              entry: sendParent({ type: "ASR_PAUSED" }),
              on: {
                CONTROL: {
                  target: "Continue",
                  //       ///// todo? reset noInputTimeout
                },
              },
            },
            Continue: { type: "final" },
          },
        },
        NLURequest: {
          invoke: {
            src: "nluPromise",
            input: ({ context }) => {
              let c: AzureLanguageCredentials;
              typeof context.params.nlu === "boolean"
                ? (c = context.azureLanguageCredentials)
                : (c = context.params.nlu);
              return {
                endpoint: c.endpoint,
                key: c.key,
                projectName: c.projectName,
                deploymentName: c.deploymentName,
                query: context.result[0].utterance,
                locale: (context.params || {}).locale || context.locale,
              };
            },
            onDone: [
              {
                actions: [
                  ({ event }) =>
                    console.error("[ASR] no NLU prediction", event.output),
                  sendParent(({ context }) => ({
                    type: "RECOGNISED",
                    value: context.result,
                  })),
                ],
                target: "WaitToStop",
                guard: ({ event }) => !(event.output.result || {}).prediction,
              },
              {
                actions: [
                  ({ event }) =>
                    console.debug(
                      "[ASR] NLU result",
                      event.output.result.prediction,
                    ),
                  sendParent(({ context, event }) => ({
                    type: "RECOGNISED",
                    value: context.result,
                    nluValue: event.output.result.prediction,
                  })),
                ],
                target: "WaitToStop",
              },
            ],
            onError: {
              actions: [
                ({ event }) => console.error("[ASR]", event.error),
                sendParent(({ context }) => ({
                  type: "RECOGNISED",
                  value: context.result,
                })),
              ],
              target: "WaitToStop",
            },
          },
        },
        Stopped: { type: "final" },
      },
    },
  },
});
