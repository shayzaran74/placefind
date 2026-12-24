import { Router } from 'express';
import { PhotoController } from '../controllers/photo.controller';

const router = Router();

router.post('/unsplash', PhotoController.searchUnsplash);
router.post('/unsplash/download', PhotoController.trackDownload);

export default router;
