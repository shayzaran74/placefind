import { Router } from 'express';
import { VenueController } from '../controllers/venue.controller';

const router = Router();

// Collection-level scanning & querying
router.post('/search', VenueController.searchAndEnrichVenues);
router.post('/scans', VenueController.startScan);
router.get('/scans', VenueController.listScans);
router.post('/scans/:id/cancel', VenueController.cancelScan);
router.post('/ingest', VenueController.ingestUrls);
router.post('/within', VenueController.findWithin);
router.get('/nearby', VenueController.findNearby);
router.get('/stats', VenueController.getStats);
router.get('/export', VenueController.exportAll);
router.get('/menu-items', VenueController.searchMenuItems);
router.post('/bulk', VenueController.bulkAction);
router.get('/jobs', VenueController.listJobs);
router.get('/jobs/:jobId', VenueController.getJobStatus);
router.get('/', VenueController.listVenues);

// Document-level routes come last so literal paths above are not shadowed by /:id
router.get('/:id', VenueController.getVenueById);
router.get('/:id/export', VenueController.exportVenue);
router.post('/:id/refresh', VenueController.refreshVenue);
router.patch('/:id', VenueController.updateVenue);
router.delete('/:id', VenueController.deleteVenue);

export default router;
