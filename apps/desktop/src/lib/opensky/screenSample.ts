// Adapted from Opensky (https://github.com/saadkamal/opensky) @ 4a9ef71015c045ef5daf0ff4c9d138876aac53f6
// Copyright (c) 2026 Saad Kamal and Opensky contributors — MIT License

import type { NormRect, Size } from './overlayGeometry';

export type PixelRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type DetailRectResult = {
  rect: PixelRect;
  region: NormRect;
};

export type DetailSampleResult<TSample> = {
  overview: TSample;
  detail: TSample;
  rect: PixelRect;
  region: NormRect;
  overviewSize: Size;
  detailSize: Size;
};

/**
 * Convert a normalized 0..1000 rectangle into exact integer pixel bounds kept
 * strictly inside the requested rectangle (ceil left/top, floor right/bottom),
 * returning both the pixel rect and the exact normalized region actually drawn.
 */
export function detailRect(
  width: number,
  height: number,
  box: NormRect,
): DetailRectResult {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    !Number.isFinite(box.x) ||
    !Number.isFinite(box.y) ||
    !Number.isFinite(box.w) ||
    !Number.isFinite(box.h)
  ) {
    throw new Error('Invalid region');
  }

  const left = Math.ceil((width * box.x) / 1000);
  const top = Math.ceil((height * box.y) / 1000);
  const wide = Math.floor((width * (box.x + box.w)) / 1000) - left;
  const tall = Math.floor((height * (box.y + box.h)) / 1000) - top;

  if (
    !(
      wide > 0 &&
      tall > 0 &&
      left >= 0 &&
      top >= 0 &&
      left + wide <= width &&
      top + tall <= height
    )
  ) {
    throw new Error('Invalid region');
  }

  return {
    rect: { x: left, y: top, width: wide, height: tall },
    region: {
      x: (left * 1000) / width,
      y: (top * 1000) / height,
      w: (wide * 1000) / width,
      h: (tall * 1000) / height,
    },
  };
}

/**
 * Downscale dimensions proportionally so the longest edge does not exceed
 * `maxSide` (default 1440px), never upscaling smaller frames.
 */
export function fitDimensions(
  width: number,
  height: number,
  maxSide = 1440,
): Size {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return { width: 1, height: 1 };
  }
  const limit = Number.isFinite(maxSide) && maxSide > 0 ? maxSide : 1440;
  const scale = Math.min(1, limit / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * Pure-TS overview + high-detail crop helper with zero Electron dependency.
 * Delegates encoding/drawing to the caller callback for both the full overview
 * frame (`detail = false`) and the close-up region (`detail = true`).
 */
export function detailSample<TSample>(
  width: number,
  height: number,
  box: NormRect,
  encode: (rect: PixelRect, targetSize: Size, detail: boolean) => TSample,
  maxSide = 1440,
): DetailSampleResult<TSample> {
  const { rect, region } = detailRect(width, height, box);
  const fullRect: PixelRect = { x: 0, y: 0, width, height };
  const overviewSize = fitDimensions(width, height, maxSide);
  const detailSize = fitDimensions(rect.width, rect.height, maxSide);
  return {
    overview: encode(fullRect, overviewSize, false),
    detail: encode(rect, detailSize, true),
    rect,
    region,
    overviewSize,
    detailSize,
  };
}
