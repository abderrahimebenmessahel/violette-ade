// lib/kernel-configs.mjs
// The 10-config table the Cognition Kernel runs against. Each entry binds
// the 7 stage functions for a single substrate. runTurn looks up the
// substrate name, executes the stages in order, returns the combined envelope.
//
// The 10 substrates come from COGNITION_KERNEL_V2.md §"The 10 configs",
// which fractured v1's 6 substrates based on Factory Round 3 pressure:
//   - BUILD fractured into website / document / slides / interactive (P5)
//   - DATA added (P3)
//   - INGEST stayed (v1.3.0, validated by P4)
//   - CHAT / RESEARCH / IMAGE / ASK / REFUSE unchanged
//
// Each config picks the Verify tier intentionally:
//   - CHAT / ASK / REFUSE use verifyMinimal (no writes possible, no need to
//     run ground-truth or artifact-shape primitives).
//   - RESEARCH / IMAGE use verifyStandard (read-only or one tool fire; some
//     claims are checkable but mtime-based witness has nothing to grip on
//     for RESEARCH).
//   - BUILD.* / DATA / INGEST use verifyFull (9 primitives including the
//     v1.4.1 hotfix guards: prose-function-leak + ground-truth mtime +
//     artifact-shape). These are the substrates that write to disk and
//     therefore need the full structurally-different witness bank.

import {
  perceiveChat, perceiveResearch, perceiveIngest, perceiveInterview,
  perceiveImage, perceiveData, perceiveAsk, perceiveRefuse, perceiveBuild,
} from './kernel-stages/perceive.mjs';
import {
  authorizeNone, authorizeReadOnly, authorizeFullSite, authorizeFullDoc,
  authorizeFullSlides, authorizeFullInteractive, authorizeData,
  authorizeImage, authorizeIngest, authorizeInterview,
} from './kernel-stages/authorize.mjs';
import {
  gatherShallow, gatherDeep, gatherIngest,
} from './kernel-stages/gather.mjs';
import {
  dispatchPureChat, dispatchToolLoop, dispatchImageDirect,
  dispatchIngestFetch, dispatchDataCompute, dispatchRefusalTemplate,
  dispatchClarifyTemplate, dispatchInterview,
} from './kernel-stages/dispatch.mjs';
import {
  verifyMinimal, verifyStandard, verifyFull,
} from './kernel-stages/verify.mjs';
import {
  recordSkip, recordFileKnowledge, recordIngestSource, recordImageKnowledge,
} from './kernel-stages/record.mjs';
import {
  emitStream, emitToolCallLines, emitImagePreview,
  emitDocumentChrome, emitRefusalOnly, emitQuestionOnly,
} from './kernel-stages/emit.mjs';

export const KERNEL_CONFIGS = {
  chat: {
    substrate: 'chat',
    perceive: perceiveChat,
    authorize: authorizeNone,
    gather: gatherShallow,
    dispatch: dispatchPureChat,
    verify: verifyMinimal,
    record: recordSkip,
    emit: emitStream,
  },

  research: {
    substrate: 'research',
    perceive: perceiveResearch,
    authorize: authorizeReadOnly,
    gather: gatherDeep,
    dispatch: dispatchToolLoop,
    verify: verifyStandard,
    record: recordFileKnowledge,
    emit: emitToolCallLines,
  },

  'build.website': {
    substrate: 'build.website',
    perceive: perceiveBuild,
    authorize: authorizeFullSite,
    gather: gatherDeep,
    dispatch: dispatchToolLoop,
    verify: verifyFull,
    record: recordFileKnowledge,
    emit: emitToolCallLines,
  },

  'build.document': {
    substrate: 'build.document',
    perceive: perceiveBuild,
    authorize: authorizeFullDoc,
    gather: gatherDeep,
    dispatch: dispatchToolLoop,
    verify: verifyFull,
    record: recordFileKnowledge,
    emit: emitDocumentChrome,
  },

  'build.slides': {
    substrate: 'build.slides',
    perceive: perceiveBuild,
    authorize: authorizeFullSlides,
    gather: gatherDeep,
    dispatch: dispatchToolLoop,
    verify: verifyFull,
    record: recordFileKnowledge,
    emit: emitToolCallLines,
  },

  'build.interactive': {
    substrate: 'build.interactive',
    perceive: perceiveBuild,
    authorize: authorizeFullInteractive,
    gather: gatherDeep,
    dispatch: dispatchToolLoop,
    verify: verifyFull,
    record: recordFileKnowledge,
    emit: emitToolCallLines,
  },

  data: {
    substrate: 'data',
    perceive: perceiveData,
    authorize: authorizeData,
    gather: gatherDeep,
    dispatch: dispatchDataCompute,
    verify: verifyFull,
    record: recordFileKnowledge,
    emit: emitToolCallLines,
  },

  image: {
    substrate: 'image',
    perceive: perceiveImage,
    authorize: authorizeImage,
    gather: gatherShallow,
    dispatch: dispatchImageDirect,
    verify: verifyStandard,
    record: recordImageKnowledge,
    emit: emitImagePreview,
  },

  ingest: {
    substrate: 'ingest',
    perceive: perceiveIngest,
    authorize: authorizeIngest,
    gather: gatherIngest,
    dispatch: dispatchIngestFetch,
    verify: verifyFull,
    record: recordIngestSource,
    emit: emitToolCallLines,
  },

  interview: {
    substrate: 'interview',
    perceive: perceiveInterview,
    authorize: authorizeInterview,
    gather: gatherShallow,
    dispatch: dispatchInterview,
    verify: verifyMinimal,
    record: recordSkip,
    emit: emitQuestionOnly,
  },

  ask: {
    substrate: 'ask',
    perceive: perceiveAsk,
    authorize: authorizeNone,
    gather: gatherShallow,
    dispatch: dispatchClarifyTemplate,
    verify: verifyMinimal,
    record: recordSkip,
    emit: emitQuestionOnly,
  },

  refuse: {
    substrate: 'refuse',
    perceive: perceiveRefuse,
    authorize: authorizeNone,
    gather: gatherShallow,
    dispatch: dispatchRefusalTemplate,
    verify: verifyMinimal,
    record: recordSkip,
    emit: emitRefusalOnly,
  },
};

// Convenience alias list so callers can validate a substrate name without
// importing the full object.
export const KERNEL_SUBSTRATES = Object.keys(KERNEL_CONFIGS);
