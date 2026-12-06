export * as TJK from "./tjk.js"

/**
 * This fork ships unguarded on every channel (`tjk`, `hop`, ...): the upstream permission machinery is
 * off, so the sites that read this take their unguarded branch. The value is a fixed `false` — there is
 * no build flag or channel that turns the guard back on.
 */
export const guardEnabled: boolean = false