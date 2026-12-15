// What the media library tells the two parts of its screen that an edition may add: the mark on one file's tile, and the line above
// the grid. Both are doors ("@edition/AltTextMark", "@edition/AltTextCount"): the library only says what it is showing, and whether
// anything is drawn, and what, is the edition's business.
import type { MediaAsset } from "@/lib/cms";

export type AltTextMarkProps = {
  /** the file whose tile this is */
  asset: MediaAsset;
};

export type AltTextCountProps = {
  /** the files the library has loaded so far: the first page, and what "Load more" has added since */
  items: MediaAsset[];
  /** the library holds more files than it has loaded, so the files in `items` are not all of them */
  hasMore: boolean;
};
