import type { ThinkingLevel } from '../status';

export const ChildAgentName = Object.freeze({
  viewer: 'viewer',
  recon: 'recon',
  worker: 'worker',
  standards: 'standards',
  spec: 'spec',
} as const);
export type ChildAgentName =
  (typeof ChildAgentName)[keyof typeof ChildAgentName];

export const CHILD_AGENT_NAMES = [
  ChildAgentName.viewer,
  ChildAgentName.recon,
  ChildAgentName.worker,
  ChildAgentName.standards,
  ChildAgentName.spec,
] as const;

export const VISION_REQUIRED_CHILDREN: readonly ChildAgentName[] = [
  ChildAgentName.viewer,
];

export type ChildModels = Partial<Record<ChildAgentName, string>>;

export type ChildThinkingLevels = Partial<
  Record<ChildAgentName, ThinkingLevel>
>;

export function childRequiresVision(name: ChildAgentName): boolean {
  return VISION_REQUIRED_CHILDREN.includes(name);
}