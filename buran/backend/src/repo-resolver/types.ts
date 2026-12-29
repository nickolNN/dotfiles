import type { RepoInfo } from '@buran/shared';

export interface RepoResolver {
  resolve(url: string): Promise<RepoInfo>;
}

export type RepoResolverFactory = (
  url: string,
  env: NodeJS.ProcessEnv,
) => RepoResolver;