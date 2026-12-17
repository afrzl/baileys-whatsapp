import { Request, Response } from 'express';
import { 
  SendMessageRequest, 
  BulkMessageRequest,
  ChatHistoryQuery,
  PollRequest
} from '@/types/index.js';
import { WhatsAppService, DatabaseService } from '@/services/index.js';
import { formatPhoneNumber, extractPhoneNumber, sleep, randomDelay, getBulkMessageDelayConfig } from '@/utils/index.js';
import { asyncHandler } from '@/middleware/index.js';

const MEDIA_FIELDS = ['image', 'video', 'audio', 'document', 'sticker'] as const;

function isPrivateOrLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === 'localhost' ||
    lower === '0.0.0.0' ||
    lower === '::1' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return true;
  }
  // Block IPv4 loopback, private, link-local / cloud metadata ranges
  if (/^127\./.test(lower)) return true;
  if (/^10\./.test(lower)) return true;
  if (/^192\.168\./.test(lower)) return true;
  if (/^169\.254\./.test(lower)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(lower)) return true;
  return false;
}

function validateMessagePayload(message: unknown): string | null {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return 'Message payload must be a valid object';
  }

  const msg = message as Record<string, unknown>;
  for (const field of MEDIA_FIELDS) {
    const mediaVal = msg[field];
    if (mediaVal === undefined) continue;

    if (typeof mediaVal === 'string') {
      return `Media field "${field}" must use an object with a public https:// url`;
    }

    if (mediaVal && typeof mediaVal === 'object' && 'url' in mediaVal) {
      const rawUrl = (mediaVal as Record<string, unknown>).url;
      if (typeof rawUrl !== 'string') {
        return `Media "${field}.url" must be a string`;
      }
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        return `Media "${field}.url" must be a valid URL (local file paths are not allowed)`;
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return `Media "${field}.url" must use http:// or https://`;
      }
      if (isPrivateOrLocalHostname(parsed.hostname)) {
        return `Media "${field}.url" cannot point to local or private network addresses`;
      }
    }
  }

  return null;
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

    const validationError = validateMessagePayload(message);
    if (validationError) {
      return res.status(400).json({
        success: false,
        message: validationError
      });
    }
    
    try {
      let targetJid = jid;
      if (type === 'number') {
        targetJid = formatPhoneNumber(jid);
      }
      
      const result = await WhatsAppService.sendMessage(
        sessionId, 
        targetJid, 
        message, 
        options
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
        error: (error as Error).message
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
    
    const results = [];
    const errors = [];
    
    // Get bulk message delay configuration
    const delayConfig = getBulkMessageDelayConfig();
    
    try {
      for (let i = 0; i < messages.length; i++) {
        const { jid, type, message, options = {} } = messages[i];
        
        try {
          const validationError = validateMessagePayload(message);
          if (validationError) {
            errors.push({ index: i, error: validationError });
            continue;
          }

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
            message, 
            options
          );
          
          results.push({ index: i, result });
        } catch (error) {
          errors.push({ 
            index: i, 
            error: (error as Error).message 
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
        error: (error as Error).message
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
      
      const result = await DatabaseService.getChatHistory(
        sessionId,
        phoneNumber,
        parseInt(page),
        parseInt(limit),
        cursor ? parseInt(cursor) : undefined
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
        error: (error as Error).message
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
        error: (error as Error).message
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
        error: (error as Error).message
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
        error: (error as Error).message
      });
    }
  });
} 