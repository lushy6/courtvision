import type { FastifyInstance, FastifyReply } from 'fastify';
import type { SaveHandle } from '@nba/schema';
import { ExtensionReadError, previewExtension, readExtensions } from './extensionReadService.js';
import { ExtensionOfferError, submitExtensionOffer, withdrawExtensionOffer } from './extensionOfferService.js';
function error(reply: FastifyReply, cause: unknown) {
    if (!(cause instanceof ExtensionReadError))
        throw cause;
    return reply.code(cause.statusCode).send({ statusCode: cause.statusCode, message: cause.message, ...(cause instanceof ExtensionOfferError ? {blockers:cause.blockers} : {}) });
}
/** Public inputs contain terms only. No route accepts history, clocks, awards or consent. */
export function registerExtensionRoutes(app: FastifyInstance, save: SaveHandle) {
    app.post<{Body:unknown}>('/api/contracts/extensions/offers', async (req,reply) => {
        try { return submitExtensionOffer(save,req.body); } catch(cause) { return error(reply,cause); }
    });
    app.post<{Body:unknown;Params:{offerId:string}}>('/api/contracts/extensions/offers/:offerId/withdraw', async (req,reply) => {
        try { return withdrawExtensionOffer(save,req.params.offerId,req.body); } catch(cause) { return error(reply,cause); }
    });
    app.get('/api/contracts/extensions', async (_req, reply) => {
        try {
            return readExtensions(save);
        }
        catch (cause) {
            return error(reply, cause);
        }
    });
    app.post<{
        Body: unknown;
    }>('/api/contracts/extensions/preview', async (req, reply) => {
        try {
            return previewExtension(save, req.body);
        }
        catch (cause) {
            return error(reply, cause);
        }
    });
}
