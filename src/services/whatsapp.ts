import { 
  DisconnectReason, 
  makeWASocket,
  WASocket,
  BufferJSON,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode';
import fs from 'fs';
import P from 'pino';
import { 
  SessionData, 
  ConnectionOptions, 
  MessageType, 
  MessageDirection 
} from '@/types/index.js';
import { extractPhoneNumber } from '@/utils/index.js';
import { useDatabaseAuthState } from '@/utils/databaseAuth.js';
import { DatabaseService } from './database.js';

// Logger
const logger = P({ level: 'silent' });

/**
 * WhatsApp Service Class
 * Handles WhatsApp connections, messaging, and session management
 */
export class WhatsAppService {
  private static sessions = new Map<string, SessionData>();
  private static sessionQRs = new Map<string, string>();
  private static reconnectAttempts = new Map<string, number>();
  private static reconnectTimers = new Map<string, NodeJS.Timeout>();

  private static clearReconnectTimer(sessionId: string): void {
    const existingTimer = this.reconnectTimers.get(sessionId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.reconnectTimers.delete(sessionId);
    }
  }

  /**
   * Get all active sessions
   * @returns Map of active sessions
   */
  static getSessions(): Map<string, SessionData> {
    return this.sessions;
  }

  /**
   * Get session QR codes
   * @returns Map of session QR codes
   */
  static getSessionQRs(): Map<string, string> {
    return this.sessionQRs;
  }

  /**
   * Create WhatsApp connection for a session
   * @param sessionId - Unique session identifier
   * @param options - Connection options
   * @returns Session data
   */
  static async createConnection(
    sessionId: string, 
    options: ConnectionOptions = {}
  ): Promise<SessionData> {
    try {
      // Check if session already exists and is authenticated
      if (this.sessions.has(sessionId)) {
        const existingSession = this.sessions.get(sessionId)!;
        if (existingSession.isAuthenticated) {
          console.log(`[${sessionId}] Session already authenticated, skipping creation`);
          return existingSession;
        }
        
        // Clean up existing socket before recreating (but keep session data for reconnection)
        console.log(`[${sessionId}] Cleaning up existing socket before recreating`);
        
        if (existingSession.socket) {
          try {
            existingSession.socket.end(undefined);
            existingSession.socket.ws.close();
            // Wait for socket to fully close
            await new Promise(resolve => setTimeout(resolve, 1000));
          } catch (error) {
            console.error(`[${sessionId}] Error ending existing socket:`, error);
          }
        }
        
        // Only delete session and QR, but DON'T call cleanup (preserve auth data)
        this.sessions.delete(sessionId);
        this.sessionQRs.delete(sessionId);
      }
      
      // Defense-in-depth: validate sessionId before touching filesystem or DB
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(sessionId)) {
        throw new Error('Invalid sessionId format');
      }

      // Clean up any existing auth folder (legacy cleanup)
      const authDir = `auth_info_${sessionId}`;
      if (fs.existsSync(authDir)) {
        console.log(`[${sessionId}] Removing legacy auth directory: ${authDir}`);
        fs.rmSync(authDir, { recursive: true, force: true });
      }
      
      // Ensure session record exists in DB before loading/saving auth state
      await DatabaseService.createSessionRecord(sessionId);

      // Use database auth state instead of file system
      const { state, saveCreds, clearAuth, cleanup } = await useDatabaseAuthState(sessionId);
      
      // Fetch latest Baileys version
      const { version, isLatest } = await fetchLatestBaileysVersion();
      console.log(`[${sessionId}] Using WA version ${version.join('.')}, isLatest: ${isLatest}`);
      
      // Enhanced socket configuration
      const socket = makeWASocket({
        auth: state,
        logger,
        browser: ['WhatsApp Multi-Session API', 'Chrome', '4.0.0'],
        version,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 30000,
        connectTimeoutMs: 60000,
        qrTimeout: 60000,
        emitOwnEvents: true,
        fireInitQueries: true,
        generateHighQualityLinkPreview: true,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        markOnlineOnConnect: false,
        retryRequestDelayMs: 250,
        maxMsgRetryCount: 5,
        getMessage: async () => undefined,
        ...options
      });

      const sessionData: SessionData = {
        socket,
        isAuthenticated: false,
        authDir: `db_auth_${sessionId}`, // Just for reference, not used for actual storage
        status: 'connecting',
        startTime: Date.now(),
        cleanup
      };

      this.sessions.set(sessionId, sessionData);

      // Set up event handlers
      this.setupEventHandlers(sessionId, socket, sessionData, saveCreds, clearAuth);

      return sessionData;
    } catch (error) {
      console.error(`[${sessionId}] Error creating WhatsApp connection:`, error);
      
      // Clean up on error
      this.sessions.delete(sessionId);
      this.sessionQRs.delete(sessionId);
      
      throw error;
    }
  }

  /**
   * Setup event handlers for WhatsApp socket
   * @param sessionId - Session identifier
   * @param socket - WhatsApp socket
   * @param sessionData - Session data
   * @param saveCreds - Save credentials function
   * @param clearAuth - Clear auth function
   */
  private static setupEventHandlers(
    sessionId: string,
    socket: WASocket,
    sessionData: SessionData,
    saveCreds: () => Promise<void>,
    clearAuth: () => Promise<void>
  ): void {
    const maxReconnectAttempts = Math.max(
      1,
      parseInt(process.env.MAX_RECONNECT_ATTEMPTS || '5', 10) || 5
    );
    const reconnectDelay = Math.max(
      1000,
      parseInt(process.env.RECONNECT_DELAY || '5000', 10) || 5000
    );

    // Enhanced event handler for connection updates
    socket.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr, isNewLogin, isOnline } = update;
      
      console.log(`[${sessionId}] Connection update:`, {
        connection,
        isNewLogin,
        isOnline,
        hasQR: !!qr,
        lastDisconnect: lastDisconnect?.error?.message
      });
      
      if (qr) {
        console.log(`[${sessionId}] QR Code received, generating data URL...`);
        try {
          const qrImage = await qrcode.toDataURL(qr, {
            margin: 2,
            width: 256,
            color: {
              dark: '#000000',
              light: '#FFFFFF'
            }
          });
          this.sessionQRs.set(sessionId, qrImage);
          await DatabaseService.updateSessionStatus(sessionId, 'waiting_qr_scan');
          console.log(`[${sessionId}] QR Code generated and stored`);
        } catch (qrError) {
          console.error(`[${sessionId}] Error generating QR code:`, qrError);
        }
      }
      
      if (connection === 'close') {
        const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        
        console.log(`[${sessionId}] Connection closed:`, {
          statusCode,
          reason: Object.keys(DisconnectReason).find(key => (DisconnectReason as any)[key] === statusCode),
          shouldReconnect,
          error: lastDisconnect?.error?.message
        });
        
        await DatabaseService.updateSessionStatus(sessionId, 'disconnected');
        sessionData.isAuthenticated = false;
        this.sessionQRs.delete(sessionId);
        
        const currentAttempts = this.reconnectAttempts.get(sessionId) || 0;

        if (shouldReconnect && currentAttempts < maxReconnectAttempts) {
          const nextAttempt = currentAttempts + 1;
          this.reconnectAttempts.set(sessionId, nextAttempt);
          console.log(`[${sessionId}] Attempting reconnection ${nextAttempt}/${maxReconnectAttempts} in ${reconnectDelay}ms...`);

          this.clearReconnectTimer(sessionId);
          const timer = setTimeout(async () => {
            this.reconnectTimers.delete(sessionId);
            console.log(`[${sessionId}] Reconnecting...`);
            try {
              const existingSession = this.sessions.get(sessionId);
              if (existingSession?.socket) {
                try {
                  existingSession.socket.end(undefined);
                  existingSession.socket.ws.close();
                } catch (e) {
                  console.log(`[${sessionId}] Error closing old socket:`, e);
                }
              }

              // Recreate connection without deleting auth data
              await this.createConnection(sessionId, {});
            } catch (error) {
              console.error(`[${sessionId}] Reconnection failed:`, error);
            }
          }, reconnectDelay);
          this.reconnectTimers.set(sessionId, timer);
        } else if (shouldReconnect && currentAttempts >= maxReconnectAttempts) {
          console.log(`[${sessionId}] Max reconnection attempts reached, stopping reconnection`);
          this.clearReconnectTimer(sessionId);
          this.reconnectAttempts.delete(sessionId);
          if (sessionData.cleanup) sessionData.cleanup();
          this.sessions.delete(sessionId);
          this.sessionQRs.delete(sessionId);
        } else {
          console.log(`[${sessionId}] Session logged out, cleaning up...`);
          this.clearReconnectTimer(sessionId);
          this.reconnectAttempts.delete(sessionId);
          if (sessionData.cleanup) sessionData.cleanup();
          this.sessions.delete(sessionId);
          this.sessionQRs.delete(sessionId);
          // Clear auth data from database on logout
          await clearAuth();
        }
      } else if (connection === 'connecting') {
        console.log(`[${sessionId}] Connecting to WhatsApp...`);
        await DatabaseService.updateSessionStatus(sessionId, 'connecting');
      } else if (connection === 'open') {
        console.log(`[${sessionId}] WhatsApp connection opened successfully`);
        sessionData.isAuthenticated = true;
        this.clearReconnectTimer(sessionId);
        this.reconnectAttempts.delete(sessionId);
        this.sessionQRs.delete(sessionId);
        await DatabaseService.updateSessionStatus(sessionId, 'connected');
        
        // Get and log connection info
        try {
          const info = socket.user;
          console.log(`[${sessionId}] Authenticated as:`, {
            id: info?.id,
            name: info?.name,
            isOnline
          });
        } catch (error) {
          console.log(`[${sessionId}] Could not get user info:`, (error as Error).message);
        }
      }
    });

    // Enhanced event handler for credentials update
    socket.ev.on('creds.update', async () => {
      try {
        await saveCreds();
        console.log(`[${sessionId}] Credentials updated and saved to database`);
      } catch (error) {
        console.error(`[${sessionId}] Error saving credentials:`, error);
      }
    });

    // Event handler for LID mapping updates (v7 feature)
    socket.ev.on('lid-mapping.update', async (update) => {
      try {
        console.log(`[${sessionId}] LID mapping update:`, update);
        // The LID mapping is automatically stored in the auth state
        // Additional custom logic can be added here if needed
      } catch (error) {
        console.error(`[${sessionId}] Error handling LID mapping update:`, error);
      }
    });

    // Event handler for incoming messages
    socket.ev.on('messages.upsert', async (messageUpdate) => {
      const { messages } = messageUpdate;
      
      for (const message of messages) {
        if (message.key.fromMe) continue;
        
        // Support for LID system - prefer Alt JID if available (contains phone number)
        const jid = message.key.remoteJid;
        const altJid = (message.key as any).remoteJidAlt || (message.key as any).participantAlt;
        const preferredJid = altJid || jid;
        
        const phoneNumber = preferredJid?.replace('@s.whatsapp.net', '').replace('@g.us', '').replace('@lid', '');
        if (!phoneNumber) continue;
        
        let messageText = '';
        let messageType: MessageType = 'unknown';
        let metadata = {};
        
        if (message.message?.conversation) {
          messageText = message.message.conversation;
          messageType = 'text';
        } else if (message.message?.extendedTextMessage?.text) {
          messageText = message.message.extendedTextMessage.text;
          messageType = 'text';
        } else if (message.message?.imageMessage) {
          messageText = message.message.imageMessage.caption || '[Image]';
          messageType = 'image';
          metadata = {
            mimetype: message.message.imageMessage.mimetype,
            fileLength: message.message.imageMessage.fileLength
          };
        } else if (message.message?.documentMessage) {
          messageText = message.message.documentMessage.title || '[Document]';
          messageType = 'document';
          metadata = {
            fileName: message.message.documentMessage.fileName,
            mimetype: message.message.documentMessage.mimetype,
            fileLength: message.message.documentMessage.fileLength
          };
        } else if (message.message?.audioMessage) {
          messageText = '[Audio]';
          messageType = 'audio';
          metadata = {
            mimetype: message.message.audioMessage.mimetype,
            seconds: message.message.audioMessage.seconds
          };
        }
        
        await DatabaseService.saveChatHistory(
          sessionId, 
          phoneNumber, 
          messageText, 
          messageType, 
          'incoming', 
          metadata
        );
      }
    });
  }

  /**
   * Send message through WhatsApp
   * @param sessionId - Session identifier
   * @param jid - Target JID
   * @param message - Message content
   * @param options - Message options
   * @returns Message result
   */
  static async sendMessage(
    sessionId: string,
    jid: string,
    message: any,
    options: any = {}
  ) {
    const sessionData = this.sessions.get(sessionId);
    
    // Check if session exists
    if (!sessionData) {
      throw new Error('Session not found. Please create a new session.');
    }
    
    // Check if session is authenticated and socket is ready
    if (!sessionData.isAuthenticated || !sessionData.socket) {
      throw new Error('Session not authenticated. Please reconnect the session.');
    }
    
    // Additional check: verify socket connection state
    const socketState = (sessionData.socket.ws as any)?.readyState;
    if (socketState !== 1) { // 1 = OPEN
      console.error(`[${sessionId}] Socket not ready, state: ${socketState}`);
      sessionData.isAuthenticated = false;
      throw new Error('WhatsApp connection is not ready. Please wait for reconnection or restart the session.');
    }

    try {
      const result = await sessionData.socket.sendMessage(jid, message, options);
      
      // Save to database
      const phoneNumber = extractPhoneNumber(jid);
      const messageText = message.text || JSON.stringify(message);
      await DatabaseService.saveChatHistory(
        sessionId, 
        phoneNumber, 
        messageText, 
        'text', 
        'outgoing'
      );
      
      return result;
    } catch (error: any) {
      // Handle connection closed error specifically
      if (error?.message?.includes('Connection Closed') || error?.output?.statusCode === 428) {
        console.error(`[${sessionId}] Connection closed during message send, marking session as disconnected`);
        sessionData.isAuthenticated = false;
        throw new Error('WhatsApp connection was closed. The session will attempt to reconnect automatically.');
      }
      throw error;
    }
  }

  /**
   * Send poll message to group
   * @param sessionId - Session identifier
   * @param jid - Group JID
   * @param name - Poll question/name
   * @param options - Poll options array
   * @param selectableCount - Number of options user can select
   * @returns Message result
   */
  static async sendPoll(
    sessionId: string,
    jid: string,
    name: string,
    options: string[],
    selectableCount: number = 1
  ) {
    const sessionData = this.sessions.get(sessionId);
    
    // Check if session exists
    if (!sessionData) {
      throw new Error('Session not found. Please create a new session.');
    }
    
    // Check if session is authenticated and socket is ready
    if (!sessionData.isAuthenticated || !sessionData.socket) {
      throw new Error('Session not authenticated. Please reconnect the session.');
    }
    
    // Additional check: verify socket connection state
    const socketState = (sessionData.socket.ws as any)?.readyState;
    if (socketState !== 1) { // 1 = OPEN
      console.error(`[${sessionId}] Socket not ready for poll, state: ${socketState}`);
      sessionData.isAuthenticated = false;
      throw new Error('WhatsApp connection is not ready. Please wait for reconnection or restart the session.');
    }

    // Create poll message
    const pollMessage = {
      poll: {
        name: name,
        values: options,
        selectableCount: selectableCount
      }
    };

    try {
      const result = await sessionData.socket.sendMessage(jid, pollMessage);
      
      // Save to database
      const phoneNumber = extractPhoneNumber(jid);
      const messageText = `Poll: ${name} - Options: ${options.join(', ')}`;
      await DatabaseService.saveChatHistory(
        sessionId, 
        phoneNumber, 
        messageText, 
        'poll', 
        'outgoing'
      );
      
      return result;
    } catch (error: any) {
      // Handle connection closed error specifically
      if (error?.message?.includes('Connection Closed') || error?.output?.statusCode === 428) {
        console.error(`[${sessionId}] Connection closed during poll send, marking session as disconnected`);
        sessionData.isAuthenticated = false;
        throw new Error('WhatsApp connection was closed. The session will attempt to reconnect automatically.');
      }
      throw error;
    }
  }

  /**
   * Get list of groups that the bot is a member of
   * @param sessionId - Session identifier
   * @returns Array of group information
   */
  static async getGroups(sessionId: string) {
    const sessionData = this.sessions.get(sessionId);
    
    // Check if session exists
    if (!sessionData) {
      throw new Error('Session not found. Please create a new session.');
    }
    
    // Check if session is authenticated and socket is ready
    if (!sessionData.isAuthenticated || !sessionData.socket) {
      throw new Error('Session not authenticated. Please reconnect the session.');
    }
    
    // Additional check: verify socket connection state
    const socketState = (sessionData.socket.ws as any)?.readyState;
    if (socketState !== 1) { // 1 = OPEN
      console.error(`[${sessionId}] Socket not ready for getGroups, state: ${socketState}`);
      sessionData.isAuthenticated = false;
      throw new Error('WhatsApp connection is not ready. Please wait for reconnection or restart the session.');
    }

    try {
      // Get all chats
      const chats = await sessionData.socket.groupFetchAllParticipating();
      
      // Format group information
      const groups = Object.values(chats).map(group => ({
        jid: group.id,
        name: group.subject,
        description: group.desc || '',
        participantsCount: group.participants?.length || 0,
        isAdmin: group.participants?.some(p => {
          const userId = sessionData.socket?.user?.id;
          // Support both LID and PN comparison
          const participantId = (p as any).id || (p as any).phoneNumber;
          return participantId === userId && 
                 (p.admin === 'admin' || p.admin === 'superadmin');
        }) || false,
        createdAt: group.creation ? new Date(group.creation * 1000) : null,
        // Support LID system - owner can be LID, ownerPn contains phone number
        owner: (group as any).ownerPn || group.owner || null,
        ownerLid: (group as any).owner || null
      }));

      return groups;
    } catch (error: any) {
      // Handle connection closed error specifically
      if (error?.message?.includes('Connection Closed') || error?.output?.statusCode === 428) {
        console.error(`[${sessionId}] Connection closed during getGroups, marking session as disconnected`);
        sessionData.isAuthenticated = false;
        throw new Error('WhatsApp connection was closed. The session will attempt to reconnect automatically.');
      }
      console.error('Error fetching groups:', error);
      throw new Error('Failed to fetch groups');
    }
  }

  /**
   * Delete session and cleanup
   * @param sessionId - Session identifier
   */
  static async deleteSession(sessionId: string): Promise<void> {
    this.clearReconnectTimer(sessionId);
    this.reconnectAttempts.delete(sessionId);

    const sessionData = this.sessions.get(sessionId);
    if (sessionData?.socket) {
      try {
        await sessionData.socket.logout();
      } catch (error) {
        console.error(`Error logging out session ${sessionId}:`, error);
      }
      try {
        sessionData.socket.end(undefined);
      } catch (error) {
        console.error(`Error ending session ${sessionId}:`, error);
      }
    }

    this.sessions.delete(sessionId);
    this.sessionQRs.delete(sessionId);

    // Always clean up database records even if session was not in memory
    await DatabaseService.clearAuthData(sessionId);
    await DatabaseService.updateSessionStatus(sessionId, 'logged_out');
  }

  /**
   * Close all active sockets and timers on graceful shutdown
   */
  static closeAllSessions(): void {
    for (const sessionId of this.reconnectTimers.keys()) {
      this.clearReconnectTimer(sessionId);
    }
    this.reconnectAttempts.clear();

    for (const [sessionId, sessionData] of this.sessions.entries()) {
      try {
        sessionData.socket?.end(undefined);
      } catch (error) {
        console.error(`[${sessionId}] Error closing socket on shutdown:`, error);
      }
    }
    this.sessions.clear();
    this.sessionQRs.clear();
  }

  /**
   * Wait for QR code generation
   * @param sessionId - Session identifier
   * @param maxAttempts - Maximum attempts to wait
   * @returns QR code or authentication status
   */
  static async waitForQR(
    sessionId: string, 
    maxAttempts: number = 40
  ): Promise<string | 'authenticated' | null> {
    let attempts = 0;
    
    return new Promise((resolve) => {
      const checkQR = () => {
        const session = this.sessions.get(sessionId);
        const qr = this.sessionQRs.get(sessionId);
        
        if (qr) {
          console.log(`[${sessionId}] QR code found after ${attempts * 1000}ms`);
          resolve(qr);
        } else if (session && session.isAuthenticated) {
          console.log(`[${sessionId}] Session authenticated while waiting for QR`);
          resolve('authenticated');
        } else if (attempts < maxAttempts) {
          attempts++;
          setTimeout(checkQR, 1000);
        } else {
          console.log(`[${sessionId}] QR wait timeout after ${maxAttempts * 1000}ms`);
          resolve(null);
        }
      };
      checkQR();
    });
  }
} 