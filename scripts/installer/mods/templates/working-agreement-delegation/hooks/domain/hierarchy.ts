import type { HierarchyIssue, HierarchyNode } from '../lib/hierarchy'

/** The labels that make an issue a wayfinder decision ticket, which is never a unit; a `wayfinder:map` issue is a container like any other. */
const decisionLabels = ['wayfinder:research', 'wayfinder:prototype', 'wayfinder:grilling', 'wayfinder:task']

/**
 * Tells whether an issue is a wayfinder decision ticket.
 * @param issue - The issue.
 * @returns Whether a decision label marks it.
 */
export const isDecisionTicket = (issue: HierarchyIssue): boolean => issue.labels.some(label => decisionLabels.includes(label))

/**
 * Names the decision label an issue carries.
 * @param issue - The issue.
 * @returns The label, or undefined for none.
 */
export const findDecisionLabel = (issue: HierarchyIssue): string | undefined => issue.labels.find(label => decisionLabels.includes(label))

/**
 * Tells whether an issue is the integration issue: the open issue labelled `roadmap`.
 * @param issue - The issue.
 * @returns Whether it is.
 */
export const isIntegrationIssue = (issue: HierarchyIssue): boolean => issue.state === 'OPEN' && issue.labels.includes('roadmap')

/**
 * Lists every node of a forest, each before its own sub-issues.
 * @param nodes - The forest.
 * @returns The nodes in tree order.
 */
export const flattenTree = (nodes: HierarchyNode[]): HierarchyNode[] => nodes.flatMap(node => [node, ...flattenTree(node.children)])

/**
 * Words a list of issues as references.
 * @param issues - The issue numbers.
 * @returns `#a, #b`, or `none`.
 */
export const nameIssues = (issues: number[]): string => issues.length ? issues.map(issue => `#${issue}`).join(', ') : 'none'
