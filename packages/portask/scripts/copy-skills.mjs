// Puts the repository's agent skills into this package, so that agents find the version that matches it.
import { cpSync, rmSync } from "node:fs"

const skills = new URL("../skills", import.meta.url)
rmSync(skills, { recursive: true, force: true })
cpSync(new URL("../../../skills", import.meta.url), skills, { recursive: true })
