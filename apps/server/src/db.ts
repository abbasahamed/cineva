import { PrismaClient } from '@prisma/client';
import { logger } from './utils/logger.js';

export const prisma = new PrismaClient({
  log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
});

export async function connectDB() {
  try {
    await prisma.$connect();
    logger.info('database_connected');
  } catch (error) {
    logger.error('database_connection_failed', { message: (error as Error)?.message });
    process.exit(1);
  }
}
