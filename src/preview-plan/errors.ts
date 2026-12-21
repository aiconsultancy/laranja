import { Schema } from "effect";

export class PlanError extends Schema.TaggedError<PlanError>()("PlanError", {
  phase: Schema.Literals([
    "arguments",
    "head",
    "remote",
    "base",
    "tree",
    "output",
    "proposal",
    "static",
    "asset",
    "listen",
    "verify",
    "store",
    "build",
    "cloud",
    "publish",
    "listing",
    "release",
    "conflict",
    "access",
    "cleanup",
  ]),
}) {}
