import type { FastifyInstance } from 'fastify';
import type { SaveHandle } from '@nba/schema';
import { mediaFeedView, refreshMediaFeed } from './feed.js';
export function registerMediaRoutes(app:FastifyInstance,save:SaveHandle){
  app.get('/api/media',async()=>mediaFeedView(save));
  app.post('/api/media/refresh',async()=>refreshMediaFeed(save));
}
