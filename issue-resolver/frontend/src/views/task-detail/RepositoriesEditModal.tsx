import { useRef, useState } from 'react';
import type { IssueRepository, SavedRepo } from '@issue-resolver/shared';
import ModalShell from '../../components/ModalShell';
import { RepositoriesEditor } from './RepositoriesEditor';

export interface RepositoriesEditModalProps {
  issueId: string;
  repositories: IssueRepository[];
  devServerPort: number | null;
  devServerPid: number | null;
  savedRepos: SavedRepo[];
  savedReposLoading: boolean;
  onClose: () => void;
}

export function RepositoriesEditModal(props: RepositoriesEditModalProps) {
  const [saving, setSavingState] = useState(false);
  const savingRef = useRef(false);

  const setSaving = (value: boolean) => {
    savingRef.current = value;
    setSavingState(value);
  };

  const requestClose = () => {
    if (savingRef.current) return;
    props.onClose();
  };

  return (
    <ModalShell
      onClose={requestClose}
      overlayTestId="repositories-modal-backdrop"
      cardTestId="repositories-edit-modal"
      title={
        <h3 className="glow text-lg font-semibold text-[#00FF41]">
          Репозитории задачи
        </h3>
      }
      classes={{
        overlay: 'bg-[#0D0208]/90 backdrop-blur-sm',
        card: 'border-[#008F11] bg-[#0D0208] p-4 shadow-[0_0_30px_rgba(0,255,65,0.2)]',
        header: 'mb-1',
      }}
    >
      <p className="mb-4 text-sm text-[#00FF41]/60">
        Выбери репозитории задачи, ветки, dev-сервер и merge request. Сохранение
        применяется дифом по строкам: удалённая строка убирается из задачи.
      </p>
      {props.savedReposLoading ? (
        <p data-testid="repositories-loading" className="text-sm text-[#00FF41]/60">
          Загружаем сохранённые репозитории…
        </p>
      ) : (
        <RepositoriesEditor
          {...props}
          requestClose={requestClose}
          saving={saving}
          setSaving={setSaving}
        />
      )}
    </ModalShell>
  );
}

export default RepositoriesEditModal;
