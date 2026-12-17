import { Router } from 'express';
import { MessageController } from '@/controllers/index.js';
import { authenticateApiKey } from '@/middleware/index.js';

const router = Router();

// Message routes (sessionId as parameter)
router.post('/:sessionId/messages/send', authenticateApiKey, MessageController.sendMessage);
router.post('/:sessionId/messages/send/bulk', authenticateApiKey, MessageController.sendBulkMessages);
router.post('/:sessionId/messages/poll', authenticateApiKey, MessageController.sendPoll);

// Chat history routes (Express 5 compatible explicit optional param)
router.get('/:sessionId/chats', authenticateApiKey, MessageController.getChatHistory);
router.get('/:sessionId/chats/:jid', authenticateApiKey, MessageController.getChatHistory);

// Contact & Group routes
router.get('/:sessionId/contacts', authenticateApiKey, MessageController.getContacts);
router.get('/:sessionId/groups', authenticateApiKey, MessageController.getGroups);

export { router as messageRoutes };