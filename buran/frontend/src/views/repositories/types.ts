import type { SavedRepo } from '@buran/shared';

export type DialogState = { mode: 'create' } | { mode: 'edit'; repo: SavedRepo };

export interface RepositoriesProps {
  createSignal?: number;
}