/**
 * Tells whether a repository write is decision prose, which the ponytail rule never gates: domain-modeling's own file layout, a glossary
 * (`GLOSSARY.md`, `GLOSSARY-MAP.md`) at any depth or a Markdown file directly in a `docs/adr` directory at any depth, which holds prose
 * with no code.
 * @param path - The resolved path, relative to its checkout's top level.
 * @returns Whether it is decision prose.
 */
export const isDecisionProse = (path: string): boolean => /(^|\/)GLOSSARY(-MAP)?\.md$/.test(path) || /(^|\/)docs\/adr\/[^/]+\.md$/.test(path)
