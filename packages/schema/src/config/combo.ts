export * as ConfigCombo from "./combo.js"

import { Schema } from "effect"
import { NonNegativeInt, optional } from "../schema.js"
import { ConfigModel } from "./model.js"

export class Info extends Schema.Class<Info>("ConfigCombo.Info")({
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
}) {}