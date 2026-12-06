export * as ConfigCombo from "./combo.js"

import { Schema } from "effect"
import { NonNegativeInt, optional } from "../schema.js"
import { ConfigModel } from "./model.js"

// The shape is shared: the class is what config files decode to, and the plain struct is what a config patch
// carries, so the generated HTTP client can type a combo patch without a class instance.
const fields = {
  name: Schema.String.check(Schema.isPattern(/^[^/\s]+$/u)).annotate({
    description: "Combo name, with no slash or whitespace, used as the model id under the combo provider.",
  }),
  models: Schema.Array(ConfigModel.Selection).annotate({
    description: "Member models, tried in order: provider/model or provider/model#variant. Any provider is allowed.",
  }),
  rotate: Schema.Boolean.pipe(optional).annotate({
    description: "Rotate which member is tried first each turn (default: true). Off always tries the first member first.",
  }),
  sticky: NonNegativeInt.pipe(optional).annotate({
    description: "With rotate on, how many turns one member is tried first before moving to the next (default: 1).",
  }),
}

export class Info extends Schema.Class<Info>("ConfigCombo.Info")(fields) {}

// A config patch carries the short `provider/model#variant` form: a plain string the generated HTTP client can
// type, unlike the selection objects in `fields`, which carry branded provider and model ids.
export const Patch = Schema.Struct({
  name: fields.name,
  models: Schema.Array(ConfigModel.Short),
  rotate: fields.rotate,
  sticky: fields.sticky,
}).annotate({ identifier: "ConfigCombo.Patch" })
export type Patch = Schema.Schema.Type<typeof Patch>