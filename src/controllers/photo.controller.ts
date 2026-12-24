import { Request, Response } from 'express';
import { ApiError, asyncHandler } from '../middleware/error';
import { UnsplashService } from '../services/unsplash.service';

export class PhotoController {
  /** POST /api/v1/photos/unsplash - { query, count, orientation, convert_webp } */
  public static searchUnsplash = asyncHandler(async (req: Request, res: Response) => {
    const { query, count, orientation, convert_webp } = req.body || {};
    if (typeof query !== 'string' || !query.trim()) {
      throw new ApiError(400, 'Arama kelimesi (query) zorunludur.');
    }

    const parsedCount = parseInt(count, 10);
    const data = await UnsplashService.searchAndProcess({
      query: query.trim().slice(0, 100),
      count: Number.isFinite(parsedCount) ? parsedCount : 10,
      orientation: typeof orientation === 'string' ? orientation : undefined,
      convertWebp: convert_webp !== false,
    });
    res.json({ status: 'success', data });
  });
}
