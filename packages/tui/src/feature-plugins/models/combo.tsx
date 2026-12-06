import { Plugin } from "@opencode/plugin/tui"
import { createSignal } from "solid-js"
import { useConfig } from "../../config"
import { useToast } from "../../ui/toast"

// TJK: `/combo` names a set of models and saves it under `combo` in config. The combo then shows up in the
// model picker as `combo/<name>` and rotates and falls back through its members (see core's combo domain).
export default Plugin.define({
  id: "opencode.combo",
  setup(context) {
    const [creating, setCreating] = createSignal(false)

    context.ui.slot({
      append: "app",
      render() {
        const config = useConfig()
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

                  await config.update((draft) => {
                    const current = draft.combo ?? []
                    draft.combo = [
                      ...current.filter((combo: { readonly name?: string }) => combo.name !== name),
                      { name, models: picked, rotate: rotate === true, sticky },
                    ]
                  })
                  toast.show({ message: `Combo ${name} saved`, variant: "success" })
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