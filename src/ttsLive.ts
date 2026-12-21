import {
  setup,
  sendParent,
  assign,
  fromCallback,
  stateIn,
  fromPromise,
  and,
  not,
  raise,
} from "xstate";

import ReconnectingEventSource from "reconnecting-eventsource";

import type {
  Agenda,
  TTSInit,
  TTSEvent,
  TTSContext,
  VoiceLiveSettings,
} from "./types";

import {
  openVoiceLiveRTCSession,
  type VoiceLiveRTCSession,
} from "./voiceLive";

const UTTERANCE_CHUNK_REGEX = /(^.*([!?]+|([.,]+\s)))/;

export const ttsMachine = setup({
  types: {} as {
    input: TTSInit;
    context: TTSContext;
    events: TTSEvent;
  },
  actions: {
    closeVoiceLiveSession: ({ context }) => {
      if (context.voiceLiveSession) {
        void context.voiceLiveSession.dispose().catch((error) => {
          console.error("[TTS Live] failed to close session", error);
        });
      }
    },
    ttsStop: ({ context }) => {
      if (context.audioBufferSourceNode) {
        try {
          context.audioBufferSourceNode.stop();
        } catch {
          // The active audio source may have stopped naturally.
        }
      }
    },
    addFiller: assign(({ context }) => {
      const spaceIndex = context.buffer.lastIndexOf(" ");
      return {
        buffer:
          context.buffer.substring(0, spaceIndex) +
          " " +
          context.ttsDefaultFiller +
          context.buffer.substring(spaceIndex),
      };
    }),
    assignCurrentVoice: assign(
      ({
        event,
      }: {
        event: { type: "STREAMING_SET_VOICE"; value: string };
      }) => {
        return {
          currentVoice: event.value,
        };
      },
    ),
    assignCurrentLocale: assign(
      ({
        event,
      }: {
        event: { type: "STREAMING_SET_LOCALE"; value: string };
      }) => {
        return {
          currentLocale: event.value,
        };
      },
    ),
    sendParentCurrentPersona: sendParent(
      ({
        event,
      }: {
        event: { type: "STREAMING_SET_PERSONA"; value: string };
      }) => ({
        type: "STREAMING_SET_PERSONA",
        value: event.value,
      }),
    ),
  },
  actors: {
    connectVoiceLiveSession: fromPromise<
      VoiceLiveRTCSession,
      {
        settings?: VoiceLiveSettings;
        voice: string;
        locale: string;
        ttsLexicon?: string;
      }
    >(async ({ input }) =>
      openVoiceLiveRTCSession({
        settings: input.settings,
        receiveAudio: true,
        session: {
          modalities: ["text", "audio"],
          voice: {
            type: "azure-standard",
            name: input.voice,
            locale: input.locale,
            ...(input.ttsLexicon
              ? { custom_lexicon_url: input.ttsLexicon }
              : {}),
          },
        },
      }),
    ),
    checkCache: fromPromise<
      any,
      { cacheURL: string; utterance: string; voice: string; locale: string }
    >(async ({ input }) => {
      const response = fetch(input.cacheURL + "check-tts", {
        method: "POST",
        body: JSON.stringify({
          utterance: input.utterance,
          voice: input.voice,
          locale: input.locale.replace("-", "_"),
        }),
      }).then((res) => res.json());
      return response;
    }),
    getAudioFromCache: fromPromise<
      any,
      {
        audioContext: AudioContext;
        cacheURL: string;
        utterance: string;
        voice: string;
        locale: string;
      }
    >(async ({ input }) => {
      const audioCtx = input.audioContext;
      const response = await fetch(input.cacheURL + "generate-tts", {
        method: "POST",
        body: JSON.stringify({
          utterance: input.utterance,
          voice: input.voice,
          locale: input.locale.replace("-", "_"),
        }),
      })
        .then((res) => res.json())
        .then((json) => json.tts_data)
        .then((data) => data.slice(2, -1))
        .then(
          (raw) => Uint8Array.from(atob(raw), (c) => c.charCodeAt(0)).buffer,
        );
      let buffer = await audioCtx.decodeAudioData(response);
      console.debug("[tts.getAudioFromCache] has received data");
      return buffer;
    }),
    getAudio: fromPromise<
      any,
      { audioContext: AudioContext; audioURL: string }
    >(async ({ input }) => {
      const response = await fetch(input.audioURL);
      const audioCtx = input.audioContext;
      let buffer = audioCtx.decodeAudioData(await response.arrayBuffer());
      return buffer;
    }),
    playAudio: fromCallback(
      ({
        sendBack,
        input,
      }: {
        sendBack: any;
        input: { audioContext: AudioContext; audioBuffer: AudioBuffer };
      }) => {
        let source = input.audioContext.createBufferSource();
        source.buffer = input.audioBuffer;
        source.connect(input.audioContext.destination);
        source.start();
        sendBack({ type: "TTS_STARTED", value: source });
        source.addEventListener("ended", () => {
          sendBack({ type: "SPEAK_COMPLETE" });
          console.debug("[TTS] SPEAK_COMPLETE (audio)");
        });
      },
    ),
    createEventsFromStream: fromCallback(
      ({ sendBack, input }: { sendBack: any; input: Agenda }) => {
        const eventSource = new ReconnectingEventSource(input.stream);
        eventSource.addEventListener("STREAMING_DONE", (_event) => {
          eventSource.close();
          sendBack({ type: "STREAMING_DONE" });
          console.debug("[TTS event stream]", { type: "STREAMING_DONE" });
        });
        eventSource.addEventListener("STREAMING_RESET", (_event) => {});
        eventSource.addEventListener("STREAMING_CHUNK", (event) => {
          sendBack({ type: "STREAMING_CHUNK", value: event.data });
          console.debug("[TTS event stream]", {
            type: "STREAMING_CHUNK",
            value: event.data,
          });
        });
        eventSource.addEventListener("STREAMING_SET_VOICE", (event) => {
          sendBack({ type: "STREAMING_SET_VOICE", value: event.data });
          console.debug("[TTS event stream]", {
            type: "STREAMING_SET_VOICE",
            value: event.data,
          });
        });
        eventSource.addEventListener("STREAMING_SET_LOCALE", (event) => {
          sendBack({ type: "STREAMING_SET_LOCALE", value: event.data });
          console.debug("[TTS event stream]", {
            type: "STREAMING_SET_LOCALE",
            value: event.data,
          });
        });
        eventSource.addEventListener("STREAMING_SET_PERSONA", (event) => {
          sendBack({ type: "STREAMING_SET_PERSONA", value: event.data });
          console.debug("[TTS event stream]", {
            type: "STREAMING_SET_PERSONA",
            value: event.data,
          });
        });
      },
    ),
    start: fromCallback<
      null,
      {
        utterance: string;
        voice: string;
        ttsLexicon: string;
        locale: string;
        audioContext: AudioContext;
        voiceLiveSession: VoiceLiveRTCSession;
        visemes?: boolean;
      }
    >(({ sendBack, input }) => {
      let stopped = false;
      let responseDone = false;
      let completionSent = false;
      let hasStarted = false;
      let requestSent = false;
      let completionTimer: ReturnType<typeof setTimeout> | undefined;

      const completeIfReady = () => {
        if (responseDone && !completionTimer && !completionSent) {
          completionTimer = setTimeout(() => {
            completionTimer = undefined;
            if (stopped || completionSent) return;
            completionSent = true;
            sendBack({ type: "SPEAK_COMPLETE" });
            console.debug("[TTS Live] SPEAK_COMPLETE");
          }, 150);
        }
      };

      const subscription = input.voiceLiveSession.subscribe((event) => {
        if (stopped) return;
        if (event.type === "response.created") {
          if (!hasStarted) {
            hasStarted = true;
            sendBack({ type: "TTS_STARTED" });
            console.debug("[TTS Live] TTS_STARTED");
          }
        } else if (event.type === "response.done") {
          responseDone = true;
          completeIfReady();
        } else if (event.type === "error" || event.type === "rtc.call.error") {
          console.error("[TTS Live] session error", event.error ?? event);
          sendBack({ type: "ERROR" });
        }
      });

      if (!input.utterance.match(/[\p{L}\p{N}]/giu)) {
        responseDone = true;
        sendBack({ type: "TTS_STARTED" });
        console.warn(
          "[TTS Live] SPEAK: (utterance doesn't contain alphanumeric characters)",
        );
        sendBack({ type: "SPEAK_COMPLETE" });
      } else {
        void (async () => {
          try {
            console.debug("[TTS Live] applying voice configuration", input.voice);
            await input.voiceLiveSession.updateSession({
              modalities: ["text", "audio"],
              voice: {
                type: "azure-standard",
                name: input.voice,
                locale: input.locale,
                ...(input.ttsLexicon
                  ? { custom_lexicon_url: input.ttsLexicon }
                  : {}),
              },
            });
            try {
              await input.voiceLiveSession.play();
            } catch (error) {
              console.warn("[TTS Live] audio playback requires user interaction", error);
            }
            requestSent = true;
            console.debug("[TTS Live] sending pre-generated message");
            await input.voiceLiveSession.sendEvent({
              type: "response.create",
              response: {
                pre_generated_assistant_message: {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "text", text: input.utterance }],
                },
              },
            });
            console.debug("[TTS Live] pre-generated message sent");
          } catch (error) {
            console.error("[TTS Live] failed to create response", error);
            sendBack({ type: "ERROR" });
          }
        })();
      }

      return () => {
        stopped = true;
        subscription.close();
        if (completionTimer) clearTimeout(completionTimer);
        if (requestSent && !completionSent) {
          void input.voiceLiveSession
            .sendEvent({ type: "response.cancel" })
            .catch(() => undefined);
          input.voiceLiveSession.pause();
        }
      };
    }),
  },
  guards: {
    bufferContainsUtterancePartReadyToBeSpoken: ({ context }) => {
      const m = context.buffer.match(UTTERANCE_CHUNK_REGEX);
      return !!m;
    },
    bufferIsNonEmpty: ({ context }) => {
      return !!context.buffer;
    },
  },
  delays: {
    /** delay between chunks after which the filler is produced */
    FILLER_DELAY: ({ context }) => {
      return context.agenda.fillerDelay;
    },
    /** maximum time between chunks */
    STREAMING_TIMEOUT: 10_000,
  },
}).createMachine({
  id: "tts",
  context: ({ input }) => ({
    azureAuthorizationToken: input.azureAuthorizationToken,
    ttsDefaultVoice: input.ttsDefaultVoice || "en-US-DavisNeural",
    ttsDefaultFillerDelay: input.ttsDefaultFillerDelay || 500,
    ttsDefaultFiller: input.ttsDefaultFiller || "um,",
    ttsLexicon: input.ttsLexicon,
    audioContext: input.audioContext,
    azureRegion: input.azureRegion,
    voiceLive: input.voiceLive,
    locale: input.locale || "en-US",
    buffer: "",
  }),
  on: {
    ERROR: { actions: sendParent({ type: "TTS_ERROR" }) },
  },
  type: "parallel",
  states: {
    Operation: {
      initial: "NotReady",
      states: {
        NotReady: {
          on: {
            READY: {
              target: "Ready",
              actions: sendParent({ type: "TTS_READY" }),
            },
          },
        },
        Ready: {
          initial: "Idle",
          states: {
            Idle: {
              id: "Idle",
              on: {
                SPEAK: [
                  {
                    target: "BufferedSpeaker",
                    guard: ({ event }) => !!event.value.stream,
                    actions: assign({
                      agenda: ({ context, event }) =>
                        event.value.fillerDelay
                          ? event.value
                          : {
                              ...event.value,
                              fillerDelay: context.ttsDefaultFillerDelay,
                            },
                    }),
                  },
                  {
                    target: "Playing",
                    guard: ({ event }) => !!event.value.audioURL,
                    actions: assign({ agenda: ({ event }) => event.value }),
                  },
                  {
                    target: "Speaking",
                    actions: [
                      assign({ agenda: ({ event }) => event.value }),
                      ({ event }) =>
                        console.debug("[TTS] SPEAK:", event.value.utterance),
                      ({ event }) =>
                        console.info(
                          "%cS】%s",
                          "font-weight: bold",
                          event.value.utterance,
                        ),
                    ],
                  },
                ],
              },
            },

            BufferedSpeaker: {
              type: "parallel",
              invoke: {
                id: "createEventsFromStream",
                src: "createEventsFromStream",
                input: ({ context }) => context.agenda,
              },
              on: {
                STOP: {
                  target: "Idle",
                },
              },
              states: {
                Buffer: {
                  initial: "BufferIdle",
                  on: {
                    STREAMING_SET_VOICE: {
                      actions: "assignCurrentVoice",
                    },
                    STREAMING_SET_LOCALE: {
                      actions: "assignCurrentLocale",
                    },
                    STREAMING_SET_PERSONA: {
                      actions: "sendParentCurrentPersona",
                    },
                  },
                  states: {
                    BufferIdle: {
                      id: "BufferIdle",
                      on: {
                        STREAMING_CHUNK: {
                          target: "Buffering",
                        },
                        STREAMING_DONE: "BufferingDone",
                      },
                    },
                    Buffering: {
                      id: "Buffering",
                      on: {
                        STREAMING_CHUNK: {
                          target: "Buffering",
                          reenter: true,
                        },
                        STREAMING_DONE: "BufferingDone",
                      },
                      after: {
                        STREAMING_TIMEOUT: {
                          target: "BufferingDone",
                          actions: () =>
                            console.error(
                              "[TTS] timeout, STREAMING_DONE event was not received from SSE",
                            ),
                        },
                      },
                      entry: [
                        assign({
                          buffer: ({ context, event }) =>
                            context.buffer + (event as any).value,
                        }),
                      ],
                    },
                    BufferingDone: {
                      id: "BufferingDone",
                      type: "final",
                    },
                  },
                },
                Speaker: {
                  initial: "SpeakingIdle",
                  states: {
                    SpeakingIdle: {
                      id: "SpeakingIdle",
                      always: [
                        {
                          target: "Speak",
                          guard: stateIn("#BufferingDone"),
                          actions: [
                            assign({
                              utteranceFromStream: ({ context }) =>
                                context.buffer,
                            }),
                            assign({
                              buffer: "",
                            }),
                          ],
                        },
                        {
                          target: "PrepareSpeech",
                          guard: "bufferContainsUtterancePartReadyToBeSpoken",
                        },
                      ],
                      after: {
                        FILLER_DELAY: {
                          target: "SpeakingIdle",
                          reenter: true,
                          actions: "addFiller",
                          guard: ({ context }) => context.buffer.includes(" "),
                        },
                      },
                    },
                    PrepareSpeech: {
                      entry: [
                        assign(({ context }) => {
                          let utterancePart: string;
                          let restOfBuffer: string;
                          const match = context.buffer.match(
                            UTTERANCE_CHUNK_REGEX,
                          );
                          utterancePart = match![0];
                          restOfBuffer = context.buffer.substring(
                            utterancePart.length,
                          );
                          return {
                            buffer: restOfBuffer,
                            utteranceFromStream: utterancePart,
                          };
                        }),
                      ],
                      always: [
                        {
                          target: "Speak",
                        },
                      ],
                    },
                    Speak: {
                      initial: "Init",
                      states: {
                        Init: {
                          always: [
                            {
                              target: "CheckCache",
                              guard: ({ context }) =>
                                !!context.agenda.cache &&
                                !!context.utteranceFromStream,
                            },
                            { target: "Go" },
                          ],
                        },
                        CheckCache: {
                          invoke: {
                            src: "checkCache",
                            input: ({ context }) => ({
                              cacheURL: context.agenda.cache,
                              utterance: context.utteranceFromStream,
                              voice:
                                context.currentVoice ||
                                context.agenda.voice ||
                                context.ttsDefaultVoice,
                              locale:
                                context.currentLocale ||
                                context.agenda.locale ||
                                context.locale,
                            }),
                            onError: "Go",
                            onDone: [
                              {
                                target: "UseCache",
                                guard: ({ event }) => event.output.blob_exists,
                                actions: ({ event }) =>
                                  console.debug(
                                    "[TTS CheckCache] cache exists",
                                    event.output,
                                  ),
                              },
                              {
                                target: "Go",
                                actions: ({ event }) =>
                                  console.debug(
                                    "[TTS CheckCache] cache does not exist",
                                    event.output,
                                  ),
                              },
                            ],
                          },
                        },
                        UseCache: {
                          initial: "GetAudio",
                          states: {
                            GetAudio: {
                              invoke: {
                                src: "getAudioFromCache",
                                input: ({ context }) => ({
                                  audioContext: context.audioContext,
                                  cacheURL: context.agenda.cache,
                                  utterance: context.utteranceFromStream,
                                  voice:
                                    context.currentVoice ||
                                    context.agenda.voice ||
                                    context.ttsDefaultVoice,
                                  locale:
                                    context.currentLocale ||
                                    context.agenda.locale ||
                                    context.locale,
                                }),
                                onDone: {
                                  target: "PlayAudio",
                                  actions: assign(({ event }) => {
                                    return {
                                      audioBuffer: event.output,
                                    };
                                  }),
                                },
                                onError: "#TtsStreamGo",
                              },
                            },
                            PlayAudio: {
                              entry: ({ context }) =>
                                console.info(
                                  "%cS】%s",
                                  "font-weight: bold",
                                  context.utteranceFromStream,
                                  "[cached]",
                                ),
                              invoke: {
                                src: "playAudio",
                                input: ({ context }) => ({
                                  audioBuffer: context.audioBuffer,
                                  audioContext: context.audioContext,
                                }),
                              },
                              on: {
                                CONTROL: "PausedAudio",
                                SPEAK_COMPLETE: [
                                  {
                                    target: "#SpeakingDone",
                                    guard: and([
                                      stateIn("#BufferingDone"),
                                      not("bufferIsNonEmpty"),
                                    ]),
                                  },
                                  { target: "#SpeakingIdle" },
                                ],
                                TTS_STARTED: {
                                  actions: [
                                    sendParent({ type: "TTS_STARTED" }),
                                    assign(({ event }) => {
                                      return {
                                        audioBufferSourceNode: event.value,
                                      };
                                    }),
                                  ],
                                },
                              },
                              exit: "ttsStop",
                            },
                            PausedAudio: {
                              on: {
                                CONTROL: "PlayAudio",
                              },
                            },
                          },
                        },
                        Go: {
                          id: "TtsStreamGo",
                          entry: [
                            ({ context }) =>
                              console.debug(
                                "[TTS] SPEAK (not cached): ",
                                context.utteranceFromStream,
                              ),
                            ({ context }) =>
                              console.info(
                                "%cS】%s",
                                "font-weight: bold",
                                context.utteranceFromStream,
                              ),
                          ],
                          invoke: {
                            src: "start",
                            input: ({ context }) => ({
                              voiceLiveSession: context.voiceLiveSession!,
                              audioContext: context.audioContext,
                              ttsLexicon: context.ttsLexicon,
                              visemes: context.agenda.visemes,
                              voice:
                                context.currentVoice ||
                                context.agenda.voice ||
                                context.ttsDefaultVoice,
                              locale:
                                context.currentLocale ||
                                context.agenda.locale ||
                                context.locale,
                              utterance: context.utteranceFromStream,
                            }),
                          },
                          on: {
                            CONTROL: "Paused",
                            SPEAK_COMPLETE: [
                              {
                                target: "#SpeakingDone",
                                guard: and([
                                  stateIn("#BufferingDone"),
                                  not("bufferIsNonEmpty"),
                                ]),
                              },
                              { target: "#SpeakingIdle" },
                            ],
                            TTS_STARTED: {
                              actions: sendParent({ type: "TTS_STARTED" }),
                            },
                          },
                          exit: "ttsStop",
                        },
                        Paused: {
                          on: {
                            CONTROL: "Go",
                          },
                        },
                      },
                    },
                    SpeakingDone: {
                      id: "SpeakingDone",
                      type: "final",
                    },
                  },
                },
              },
              onDone: {
                target: "Idle",
                actions: sendParent({ type: "SPEAK_COMPLETE" }),
              },
            },

            Playing: {
              on: {
                SPEAK_COMPLETE: {
                  target: "Idle",
                  actions: sendParent({ type: "SPEAK_COMPLETE" }),
                },
                TTS_STARTED: {
                  actions: [
                    sendParent({ type: "TTS_STARTED" }),
                    assign(({ event }) => {
                      return { audioBufferSourceNode: event.value };
                    }),
                  ],
                },
                STOP: {
                  target: "Idle",
                },
              },
              initial: "FetchAudio",
              states: {
                FetchAudio: {
                  invoke: {
                    src: "getAudio",
                    input: ({ context }) => ({
                      audioContext: context.audioContext,
                      audioURL: context.agenda.audioURL,
                    }),
                    onDone: {
                      target: "PlayAudio",
                      actions: assign(({ event }) => {
                        return { audioBuffer: event.output };
                      }),
                    },
                    onError: {
                      target: "#Speaking",
                    },
                  },
                },
                PlayAudio: {
                  entry: [
                    ({ context }) =>
                      console.debug(
                        "[TTS] SPEAK (cached): ",
                        context.utteranceFromStream,
                      ),
                    ({ context }) =>
                      console.info(
                        "%cS】%s",
                        "font-weight: bold",
                        context.utteranceFromStream,
                      ),
                  ],
                  invoke: {
                    src: "playAudio",
                    input: ({ context }) => ({
                      audioContext: context.audioContext,
                      audioBuffer: context.audioBuffer,
                    }),
                  },
                  on: {
                    CONTROL: "AudioPaused",
                  },
                  exit: "ttsStop",
                },
                AudioPaused: {
                  on: {
                    CONTROL: "PlayAudio",
                  },
                },
              },
            },

            Speaking: {
              id: "Speaking",
              initial: "Go",
              on: {
                STOP: {
                  target: "Idle",
                },
                TTS_STARTED: {
                  actions: sendParent({ type: "TTS_STARTED" }),
                },
                VISEME: {
                  actions: sendParent(
                    ({ event }: { event: { type: "VISEME"; value: any } }) => ({
                      type: "VISEME",
                      value: event.value,
                    }),
                  ),
                },
                SPEAK_COMPLETE: {
                  target: "Idle",
                },
              },
              exit: sendParent({ type: "SPEAK_COMPLETE" }),
              states: {
                Go: {
                  invoke: {
                    src: "start",
                    input: ({ context }) => ({
                      voiceLiveSession: context.voiceLiveSession!,
                      audioContext: context.audioContext,
                      ttsLexicon: context.ttsLexicon,
                      voice: context.agenda.voice || context.ttsDefaultVoice,
                      visemes: context.agenda.visemes,
                      // streamURL: context.agenda.streamURL,
                      locale:
                        context.currentLocale ||
                        context.agenda.locale ||
                        context.locale,
                      utterance: context.agenda.utterance,
                    }),
                  },
                  on: {
                    CONTROL: "Paused",
                  },
                  exit: "ttsStop",
                },
                Paused: {
                  on: {
                    SPEAK_COMPLETE: {},
                    CONTROL: "Go",
                  },
                },
              },
            },
          },
        },
      },
    },
    LiveSession: {
      initial: "Connecting",
      states: {
        Connecting: {
          invoke: {
            id: "voiceLiveSession",
            src: "connectVoiceLiveSession",
            input: ({ context }) => ({
              settings: context.voiceLive,
              voice: context.ttsDefaultVoice,
              locale: context.locale,
              ttsLexicon: context.ttsLexicon,
            }),
            onDone: {
              target: "Connected",
              actions: [
                assign({ voiceLiveSession: ({ event }) => event.output }),
                raise(({ event }) => ({
                  type: "READY",
                  value: { voiceLiveSession: event.output },
                })),
              ],
            },
            onError: {
              target: "Failed",
              actions: [
                ({ event }) =>
                  console.error("[TTS Live] failed to connect", event.error),
                raise({ type: "ERROR" }),
              ],
            },
          },
        },
        Connected: { exit: "closeVoiceLiveSession" },
        Failed: {},
      },
    },
  },
});
