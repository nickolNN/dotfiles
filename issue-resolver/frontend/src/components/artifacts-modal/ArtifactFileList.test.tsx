import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { WorkspaceFile } from '@issue-resolver/shared';
import ArtifactFileList from './ArtifactFileList';

const file = (relPath: string, size = 100): WorkspaceFile => ({
  name: relPath.split('/').pop() as string,
  rel_path: relPath,
  size,
  mime_type: 'text/plain',
});

const FILES = [
  file('README.md'),
  file('plan.md'),
  file('figma/tokens.json', 500),
  file('figma/capture/raw/nodes-1.json', 700),
  file('figma/capture/raw/nodes-2.json', 800),
  file('figma/capture/pages/page-1.png', 900),
  file('screenshots/iter29/shot.png', 1000),
  file('styles/src/components/tooltip.css', 1100),
];

afterEach(cleanup);

function renderList(files: WorkspaceFile[] = FILES, selectedPath: string | null = null) {
  const onSelect = vi.fn();
  render(
    <ArtifactFileList
      issueId="issue-1"
      files={files}
      selectedPath={selectedPath}
      onSelect={onSelect}
    />,
  );
  return onSelect;
}

const paths = (): string[] =>
  screen.queryAllByTestId('artifact-file').map((node) => node.dataset.path ?? '');

const folderNames = (): string[] =>
  screen.queryAllByTestId('artifact-folder').map((node) => node.dataset.path ?? '');

const openFolder = (path: string): void => {
  const row = screen
    .getAllByTestId('artifact-folder')
    .find((node) => node.dataset.path === path);
  if (!row) throw new Error(`no folder row: ${path}`);
  fireEvent.click(row);
};

describe('ArtifactFileList — дерево', () => {
  it('shows root files and top-level folders, nothing deeper', () => {
    renderList();

    expect(paths().sort()).toEqual(['README.md', 'plan.md']);
    expect(folderNames()).toEqual(['figma', 'screenshots', 'styles']);
  });

  it('puts folders above the loose files at every level', () => {
    renderList();

    const order = [
      ...screen.getAllByTestId('artifact-folder'),
      ...screen.getAllByTestId('artifact-file'),
    ].map((node) => node.dataset.path ?? '');
    expect(order.slice(0, 3)).toEqual(['figma', 'screenshots', 'styles']);

    openFolder('styles');
    const nested = screen.getAllByTestId('artifact-folder').length;
    expect(nested).toBe(4); // styles/src joined the list, below the root files
  });

  it('counts every file and byte under a folder', () => {
    renderList();

    const figma = screen
      .getAllByTestId('artifact-folder')
      .find((node) => node.dataset.path === 'figma');
    expect(figma).toHaveTextContent('4');
    expect(figma).toHaveTextContent('2.8 КБ');
  });

  it('opens a folder on click and shows its children nested', () => {
    renderList();

    openFolder('figma');
    expect(paths().filter((path) => path.startsWith('figma/'))).toEqual([
      'figma/tokens.json',
    ]);
    expect(folderNames()).toEqual([
      'figma',
      'figma/capture',
      'screenshots',
      'styles',
    ]);

    openFolder('figma/capture');
    expect(folderNames()).toEqual([
      'figma',
      'figma/capture',
      'figma/capture/pages',
      'figma/capture/raw',
      'screenshots',
      'styles',
    ]);
    expect(paths().filter((path) => path.startsWith('figma/capture/'))).toEqual([]);

    openFolder('figma/capture/raw');
    expect(paths().filter((path) => path.startsWith('figma/capture/'))).toEqual([
      'figma/capture/raw/nodes-1.json',
      'figma/capture/raw/nodes-2.json',
    ]);
  });

  it('closes a folder again on the second click', () => {
    renderList();

    openFolder('figma');
    openFolder('figma');

    expect(paths().sort()).toEqual(['README.md', 'plan.md']);
  });

  it('reveals every file when expanded and selects a file on click', () => {
    const onSelect = renderList();
    fireEvent.click(screen.getByTestId('artifact-expand-all'));

    expect(paths()).toHaveLength(FILES.length);

    const row = screen
      .getAllByTestId('artifact-file')
      .find((node) => node.dataset.path === 'figma/capture/pages/page-1.png');
    fireEvent.click(row as HTMLElement);
    expect(onSelect).toHaveBeenCalledWith('figma/capture/pages/page-1.png');

    fireEvent.click(screen.getByTestId('artifact-collapse-all'));
    expect(paths().sort()).toEqual(['README.md', 'plan.md']);
  });
});

describe('ArtifactFileList — поиск', () => {
  const type = (value: string): void => {
    fireEvent.change(screen.getByTestId('artifact-search'), {
      target: { value },
    });
  };

  it('filters by a case-insensitive path substring', () => {
    renderList();

    type('NODES');

    expect(paths()).toEqual([
      'figma/capture/raw/nodes-1.json',
      'figma/capture/raw/nodes-2.json',
    ]);
    expect(screen.getByTestId('artifact-match-count')).toHaveTextContent(
      '2 из 8',
    );
  });

  it('needs every word to appear somewhere in the path', () => {
    renderList();

    type('figma capture');
    expect(paths()).toEqual([
      'figma/capture/pages/page-1.png',
      'figma/capture/raw/nodes-1.json',
      'figma/capture/raw/nodes-2.json',
    ]);

    type('figma tooltip');
    expect(paths()).toEqual([]);
    expect(screen.getByTestId('artifact-empty')).toHaveTextContent('figma tooltip');
  });

  it('auto-expands the folders it matched into', () => {
    renderList();

    type('tooltip.css');

    expect(paths()).toEqual(['styles/src/components/tooltip.css']);
    expect(
      screen.getAllByTestId('artifact-folder').map((node) => node.dataset.open),
    ).toEqual(['true', 'true', 'true']);
  });

  it('keeps the folder of the selected file open after the search is cleared', () => {
    renderList(FILES, 'figma/capture/raw/nodes-1.json');

    type('nodes');
    type('');

    expect(folderNames()).toEqual([
      'figma',
      'figma/capture',
      'figma/capture/pages',
      'figma/capture/raw',
      'screenshots',
      'styles',
    ]);
    expect(
      screen
        .getAllByTestId('artifact-folder')
        .map((node) => `${node.dataset.path}:${node.dataset.open}`),
    ).toEqual([
      'figma:true',
      'figma/capture:true',
      'figma/capture/pages:false',
      'figma/capture/raw:true',
      'screenshots:false',
      'styles:false',
    ]);
    expect(paths().filter((path) => path.startsWith('figma/'))).toEqual([
      'figma/capture/raw/nodes-1.json',
      'figma/capture/raw/nodes-2.json',
      'figma/tokens.json',
    ]);
    expect(paths().filter((path) => !path.includes('/')).sort()).toEqual([
      'README.md',
      'plan.md',
    ]);
  });
});
