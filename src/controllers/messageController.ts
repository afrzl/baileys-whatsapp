import { Request, Response } from 'express';
import { 
  SendMessageRequest, 
  BulkMessageRequest,
  ChatHistoryQuery,
  PollRequest
} from '@/types/index.js';
import { WhatsAppService, DatabaseService } from '@/services/index.js';
import { formatPhoneNumber, extractPhoneNumber, sleep, randomDelay, getBulkMessageDelayConfig } from '@/utils/index.js';
import { sanitizeMessagePayload, sanitizeSendOptions } from '@/utils/safeMedia.js';
import { asyncHandler } from '@/middleware/index.js';

const MAX_BULK_MESSAGES = 100;
const isDev = () => process.env.NODE_ENV === 'development';

function parseBoundedInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'string' || typeof raw === 'number' ? parseInt(String(raw), 10) : NaN;
  if (!Number.isFinite(n) || Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Message Controller
 * Handles all message-related API endpoints
 */
export class MessageController {
  /**
   * POST /:sessionId/messages/send - Send single message
   */
  static sendMessage = asyncHandler(async (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId);
    const { jid, type, message, options = {} }: SendMessageRequest = req.body;
    
    const sessions = WhatsAppService.getSessions();
    const sessionData = sessions.get(sessionId);
    
    if (!sessionData || !sessionData.isAuthenticated) {
      return res.status(400).json({
        success: false,
        message: 'Session not found or not authenticated'
      });
    }
    
    if (!jid || !message) {
      return res.status(400).json({
        success: false,
        message: 'JID and message are required'
      });
    }

    let sanitizedMessage: Record<string, unknown>;
    try {
      sanitizedMessage = await sanitizeMessagePayload(message);
    } catch (validationError) {
      return res.status(400).json({
        success: false,
        message: (validationError as Error).message
      });
    }
    const safeOptions = sanitizeSendOptions(options);
    
    try {
      let targetJid = jid;
      if (type === 'number') {
        targetJid = formatPhoneNumber(jid);
      }
      
      const result = await WhatsAppService.sendMessage(
        sessionId, 
        targetJid, 
        sanitizedMessage, 
        safeOptions
      );
      
      res.json({
        success: true,
        data: result
      });
    } catch (error) {
      console.error('Error sending message:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to send message',
        ...(isDev() ? { error: (error as Error).message } : {})
      });
    }
  });

  /**
   * POST /:sessionId/messages/send/bulk - Send bulk messages
   */
  static sendBulkMessages = asyncHandler(async (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId);
    const messages: BulkMessageRequest[] = req.body;
    
    const sessions = WhatsAppService.getSessions();
    const sessionData = sessions.get(sessionId);
    
    if (!sessionData || !sessionData.isAuthenticated) {
      return res.status(400).json({
        success: false,
        message: 'Session not found or not authenticated'
      });
    }
    
    if (!Array.isArray(messages)) {
      return res.status(400).json({
        success: false,
        message: 'Request body must be an array of messages'
      });
    }

    if (messages.length > MAX_BULK_MESSAGES) {
      return res.status(400).json({
        success: false,
        message: `Bulk message limit exceeded (maximum ${MAX_BULK_MESSAGES} messages per request)`
      });
    }
    
    const results = [];
    const errors = [];
    
    // Get bulk message delay configuration
    const delayConfig = getBulkMessageDelayConfig();
    
    try {
      for (let i = 0; i < messages.length; i++) {
        const item = messages[i];
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          errors.push({ index: i, error: 'Each bulk message entry must be an object' });
          continue;
        }
        const { jid, type, message, options = {} } = item;
        
        try {
          if (!jid || !message) {
            errors.push({ index: i, error: 'JID and message are required' });
            continue;
          }

          const sanitizedMessage = await sanitizeMessagePayload(message);
          const safeOptions = sanitizeSendOptions(options);

          if (i > 0) {
            // Enforce minimum delay of 10-15 seconds between messages for safety
            // This prevents WhatsApp from flagging bulk messages as spam
            const safeDelay = randomDelay(delayConfig.minDelay, delayConfig.maxDelay);
            console.log(`[Bulk] Waiting ${safeDelay}ms before sending message ${i + 1}/${messages.length}`);
            await sleep(safeDelay);
          }
          
          let targetJid = jid;
          if (type === 'number') {
            targetJid = formatPhoneNumber(jid);
          }
          
          const result = await WhatsAppService.sendMessage(
            sessionId, 
            targetJid, 
            sanitizedMessage, 
            safeOptions
          );
          
          results.push({ index: i, result });
        } catch (error) {
          errors.push({ 
            index: i, 
            error: isDev() ? (error as Error).message : 'Failed to send message'
          });
        }
      }
      
      res.json({ 
        success: true,
        results, 
        errors 
      });
    } catch (error) {
      console.error('Error sending bulk messages:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to send bulk messages',
        ...(isDev() ? { error: (error as Error).message } : {})
      });
    }
  });

  /**
   * GET /:sessionId/chats/:jid? - Get chat history
   */
  static getChatHistory = asyncHandler(async (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId);
    const jid = req.params.jid ? String(req.params.jid) : undefined;
    const { page = '1', limit = '25', cursor }: ChatHistoryQuery = req.query;
    
    try {
      let phoneNumber: string | undefined;
      
      if (jid) {
        phoneNumber = extractPhoneNumber(jid);
      }
      
      const parsedPage = parseBoundedInt(page, 1, 1, 10000);
      const parsedLimit = parseBoundedInt(limit, 25, 1, 100);
      const parsedCursor = cursor !== undefined ? parseBoundedInt(cursor, 0, 1, Number.MAX_SAFE_INTEGER) : undefined;

      const result = await DatabaseService.getChatHistory(
        sessionId,
        phoneNumber,
        parsedPage,
        parsedLimit,
        parsedCursor && parsedCursor > 0 ? parsedCursor : undefined
      );
      
      res.json({
        success: true,
        ...result
      });
    } catch (error) {
      console.error('Error fetching chat history:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to fetch chat history',
        ...(isDev() ? { error: (error as Error).message } : {})
      });
    }
  });

  /**
   * GET /:sessionId/contacts - Get contact list
   */
  static getContacts = asyncHandler(async (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId);
    const { limit = '25', cursor, search } = req.query;
    
    const sessions = WhatsAppService.getSessions();
    const sessionData = sessions.get(sessionId);
    
    if (!sessionData || !sessionData.isAuthenticated) {
      return res.status(400).json({
        success: false,
        message: 'Session not found or not authenticated'
      });
    }
    
    try {
      // For now, return empty array as contact implementation depends on Baileys store
      // This can be expanded later when implementing contact management
      res.json({
        success: true,
        data: [],
        cursor: null,
        message: 'Contact list feature not yet implemented'
      });
    } catch (error) {
      console.error('Error fetching contacts:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to fetch contacts',
        ...(isDev() ? { error: (error as Error).message } : {})
      });
    }
  });

  /**
   * POST /:sessionId/messages/poll - Send poll message to group
   */
  static sendPoll = asyncHandler(async (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId);
    const { jid, type, name, options, selectableCount = 1 }: PollRequest = req.body;
    
    const sessions = WhatsAppService.getSessions();
    const sessionData = sessions.get(sessionId);
    
    if (!sessionData || !sessionData.isAuthenticated) {
      return res.status(400).json({
        success: false,
        message: 'Session not found or not authenticated'
      });
    }
    
    // Validate required fields
    if (!jid || !name || !options || !Array.isArray(options)) {
      return res.status(400).json({
        success: false,
        message: 'JID, poll name, and options array are required'
      });
    }
    
    // Validate options array
    if (options.length < 2 || options.length > 12) {
      return res.status(400).json({
        success: false,
        message: 'Poll must have between 2 and 12 options'
      });
    }
    
    // Validate selectable count
    if (selectableCount < 1 || selectableCount > options.length) {
      return res.status(400).json({
        success: false,
        message: 'Selectable count must be between 1 and the number of options'
      });
    }
    
    try {
      let targetJid = jid;
      if (type === 'number') {
        targetJid = formatPhoneNumber(jid);
      }
      
      // Check if it's a group JID (groups end with @g.us)
      if (!targetJid.endsWith('@g.us')) {
        return res.status(400).json({
          success: false,
          message: 'Polls can only be sent to groups'
        });
      }
      
      const result = await WhatsAppService.sendPoll(
        sessionId,
        targetJid,
        name,
        options,
        selectableCount
      );
      
      res.json({
        success: true,
        data: result
      });
    } catch (error) {
      console.error('Error sending poll:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to send poll',
        ...(isDev() ? { error: (error as Error).message } : {})
      });
    }
  });

  /**
   * GET /:sessionId/groups - Get list of groups
   */
  static getGroups = asyncHandler(async (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId);
    
    const sessions = WhatsAppService.getSessions();
    const sessionData = sessions.get(sessionId);
    
    if (!sessionData || !sessionData.isAuthenticated) {
      return res.status(400).json({
        success: false,
        message: 'Session not found or not authenticated'
      });
    }
    
    try {
      const groups = await WhatsAppService.getGroups(sessionId);
      
      res.json({
        success: true,
        data: groups,
        count: groups.length
      });
    } catch (error) {
      console.error('Error fetching groups:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to fetch groups',
        ...(isDev() ? { error: (error as Error).message } : {})
      });
    }
  });
} 