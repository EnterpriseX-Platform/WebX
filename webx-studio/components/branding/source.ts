// What the branding screens tell the two parts of them that an edition may add: the figure beside the accent colour, and the preview
// beside the breaking-news banner's settings. Both are doors ("@edition/BrandContrast", "@edition/BannerPreview"): the screens only
// say what is in their boxes, and whether anything is drawn, and what, is the edition's business.

export type BrandContrastProps = {
  /** the accent colour as it is in the box just now: picked or typed, and not checked, so it may be half a colour */
  color: string;
};

export type BannerSeverity = "info" | "warning" | "critical";

export type BannerPreviewProps = {
  /** the banner is switched on for the public site */
  active: boolean;
  severity: BannerSeverity;
  /** the boxes as they are just now, typed or not yet saved */
  message: string;
  url: string;
  linkLabel: string;
};
