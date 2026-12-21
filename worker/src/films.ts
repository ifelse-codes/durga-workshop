// Where finished films go. The Worker owns the storage credentials; workshop jobs never see them.
export interface Films {
  upload(o: { name: string; bytes: ArrayBuffer; type: string }): Promise<{ url: string } | null>;
}

/** Nothing is stored while Loom is not connected. A missing film is reported as missing. */
export const noFilms: Films = { upload: async () => null };

/** One film, before or after, may not be larger than this. */
export const MAX_FILM_BYTES = 40 * 1024 * 1024;

export type FilmWhich = 'before' | 'after';
export const isFilmWhich = (value: unknown): value is FilmWhich => value === 'before' || value === 'after';
