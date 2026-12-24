import { Request, Response } from 'express';
import { ApiError, asyncHandler } from '../middleware/error';
import { UnsplashService } from '../services/unsplash.service';

export class PhotoController {
  /** POST /api/v1/photos/unsplash - { query, count, orientation } */
  public static searchUnsplash = asyncHandler(async (req: Request, res: Response) => {
    const { query, count, orientation } = req.body || {};
    if (typeof query !== 'string' || !query.trim()) {
      throw new ApiError(400, 'Arama kelimesi (query) zorunludur.');
    }

    const parsedCount = parseInt(count, 10);
    const data = await UnsplashService.searchAndProcess({
      query: query.trim().slice(0, 100),
      count: Number.isFinite(parsedCount) ? parsedCount : 10,
      orientation: typeof orientation === 'string' ? orientation : undefined,
    });
    res.json({ status: 'success', data });
  });

  /** POST /api/v1/photos/unsplash/download - { download_location } */
  public static trackDownload = asyncHandler(async (req: Request, res: Response) => {
    await UnsplashService.trackDownload(req.body?.download_location);
    res.json({ status: 'success' });
  });
}
