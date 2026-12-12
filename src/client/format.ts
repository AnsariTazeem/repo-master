

export const statusLabels = { A: 'Added', D: 'Deleted', M: 'Modified', T: 'Type changed' } as const;

export const isPending = (status?: string) => status === 'queued' || status === 'importing' || status === 'browsable';

export const shortRevision = (revision: string) => revision.slice(0, 7);

export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
