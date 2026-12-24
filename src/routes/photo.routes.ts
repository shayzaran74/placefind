import { Router } from 'express';
import { PhotoController } from '../controllers/photo.controller';

const router = Router();

router.post('/unsplash', PhotoController.searchUnsplash);

export default router;
