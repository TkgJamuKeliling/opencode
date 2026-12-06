import { Plugin } from "@opencode/plugin/tui"
import { createSignal } from "solid-js"
import { useToast } from "../../ui/toast"

type ComboModel = { readonly providerID: string; readonly model: string; readonly variant?: string }
type Combo = {
  readonly name: string
  readonly models: ReadonlyArray<ComboModel>
  readonly rotate?: boolean
  readonly sticky?: number
}

// A stored combo names its members as short "provider/model#variant" strings; the server decodes them.
const shortModel = (model: ComboModel) =>
  `${model.providerID}/${model.model}${model.variant ? `#${model.variant}` : ""}`

// TJK: `/combo` names a set of models and saves it under `combo` in the SERVER config. The combo then shows
// up in the model picker as `combo/<name>` and rotates and falls back through its members (see core's combo
// domain). It must be the server config, because the combo provider and the runner run on the server.
export default Plugin.define({
  id: "opencode.combo",
  setup(context) {
    const [creating, setCreating] = createSignal(false)

    context.ui.slot({
      append: "app",
      render() {
        const toast = useToast()

        context.keymap.layer(() => ({
          mode: "global",
          commands: [
            {
              id: "combo.create",
              title: "Create a model combo",
              description: "Name a set of models that rotate and fall back through one another",
              group: "Models",
              palette: true,
              slash: { name: "combo", arguments: true },
              async run(input) {
                if (creating()) return
                const name = (
                  input?.trim() || (await context.ui.dialog.prompt({ title: "/combo", placeholder: "Combo name" }))
                )?.trim()
                if (!name) return
                if (!/^[^/\s]+$/.test(name)) {
                  toast.show({ message: "A combo name has no slash or space", variant: "warning" })
                  return
                }

                const models = context.data.location.model.list(context.location) ?? []
                const picked: string[] = []
                setCreating(true)
                try {
                  while (true) {
                    const choice = await context.ui.dialog.select({
                      title: `Models for ${name} (${picked.length} picked)`,
                      placeholder: "Search models",
                      options: models
                        .filter((model) => !picked.includes(`${model.providerID}/${model.id}`))
                        .map((model) => ({
                          title: `${model.providerID}/${model.id}`,
                          value: `${model.providerID}/${model.id}`,
                          description: model.name,
                        })),
                    })
                    if (choice === undefined) break
                    picked.push(choice)
                    const more = await context.ui.dialog.confirm({
                      title: "Add another?",
                      message: `${picked.length} model${picked.length === 1 ? "" : "s"} picked`,
                      label: { confirm: "Add another", cancel: "Done" },
                    })
                    if (!more) break
                  }
                  if (picked.length === 0) return

                  const rotate = await context.ui.dialog.confirm({
                    title: "Rotate?",
                    message: "Rotate which member is tried first each turn?",
                    label: { confirm: "Rotate", cancel: "Always first" },
                  })
                  let sticky = 1
                  if (rotate) {
                    const text = await context.ui.dialog.prompt({
                      title: "Sticky",
                      description: "Turns one member is tried first before the next",
                      placeholder: "1",
                      value: "1",
                    })
                    sticky = Math.max(1, Number(text ?? "1") || 1)
                  }

                  // The combo provider and the runner read the server config, so save the combo there.
                  try {
                    const entries = await context.client.config.get({ location: context.location })
                    const existing = entries.flatMap((entry) =>
                      entry.type === "document" && Array.isArray(entry.info.combo)
                        ? (entry.info.combo as ReadonlyArray<Combo>).map((combo) => ({
                            name: combo.name,
                            models: combo.models.map(shortModel),
                            rotate: combo.rotate,
                            sticky: combo.sticky,
                          }))
                        : [],
                    )
                    await context.client.experimental.config.update({
                      combo: [
                        ...existing.filter((combo) => combo.name !== name),
                        { name, models: picked, rotate: rotate === true, sticky },
                      ],
                    })
                    toast.show({ message: `Combo ${name} saved`, variant: "success" })
                  } catch (error) {
                    toast.show({
                      message: `Could not save combo: ${error instanceof Error ? error.message : String(error)}`,
                      variant: "error",
                    })
                  }
                } finally {
                  setCreating(false)
                }
              },
            },
          ],
        }))
      },
    })
  },
})