export type Policy = "disable" | "notify" | "auto"
export type Action = "none" | "notify" | "auto"

const maximumComponent = "9007199254740991"
const versionPattern =
  /^v?([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

export function action(current: string, latest: string, policy: Policy): Action {
  if (policy === "disable") return "none"
  const currentVersion = parseReleaseVersion(current)
  const latestVersion = parseReleaseVersion(latest)
  // Only a strictly newer release is offered. A build ahead of the newest release (a local or channel
  // build such as hop's 2.4.5 vs the newest 2.3.5 tag) must never be told to move backwards.
  if (!currentVersion || !latestVersion || compareVersions(latestVersion, currentVersion) <= 0) return "none"
  return policy
}

type Release = NonNullable<ReturnType<typeof parseReleaseVersion>>

/** semver precedence: core first, then a prerelease ranking below its own release. */
function compareVersions(left: Release, right: Release): number {
  const leftCore = left.core.split(".")
  const rightCore = right.core.split(".")
  for (let index = 0; index < leftCore.length; index++) {
    const difference = Number(leftCore[index]) - Number(rightCore[index])
    if (difference !== 0) return difference < 0 ? -1 : 1
  }
  return comparePrerelease(left.prerelease, right.prerelease)
}

function comparePrerelease(left: readonly string[], right: readonly string[]): number {
  if (left.length === 0 || right.length === 0) {
    if (left.length === right.length) return 0
    // A version without a prerelease ranks above one with it.
    return left.length === 0 ? 1 : -1
  }
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const a = left[index]
    const b = right[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    if (a === b) continue
    const aNumeric = /^[0-9]+$/.test(a)
    const bNumeric = /^[0-9]+$/.test(b)
    if (aNumeric && bNumeric) {
      const difference = Number(a) - Number(b)
      if (difference !== 0) return difference < 0 ? -1 : 1
      continue
    }
    // A numeric identifier always ranks below an alphanumeric one.
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1
    return a < b ? -1 : 1
  }
  return 0
}

export function parseReleaseVersion(input: string) {
  if (input.length > 256) return
  const match = input.trim().match(versionPattern)
  if (!match) return
  if ([match[1], match[2], match[3]].some(invalidComponent)) return
  if (
    match[4]
      ?.split(".")
      .some((identifier) => identifier.length > 1 && identifier.startsWith("0") && /^[0-9]+$/.test(identifier))
  )
    return
  return {
    major: match[1],
    core: `${match[1]}.${match[2]}.${match[3]}`,
    prerelease: match[4]?.split(".") ?? [],
  }
}

function invalidComponent(value: string) {
  if (value.length > 1 && value.startsWith("0")) return true
  if (value.length !== maximumComponent.length) return value.length > maximumComponent.length
  return value > maximumComponent
}
