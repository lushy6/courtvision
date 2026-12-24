'use server';
import { previewExtensionRequest, submitExtensionRequest, withdrawExtensionRequest, type ExtensionTerms, type ExtensionCommand } from './extension-api';
export async function previewExtensionAction(terms:ExtensionTerms){return previewExtensionRequest(terms);}
export async function submitExtensionAction(command:ExtensionCommand){return submitExtensionRequest(command);}
export async function withdrawExtensionAction(id:string){return withdrawExtensionRequest(id);}
