export type CustomProviderProtocol = 'openai' | 'anthropic';

export interface CustomProviderRecord {
    id: string;
    name: string;
    baseUrl: string;
    protocol: CustomProviderProtocol;
    apiKey?: string;
    createdAt: number;
    updatedAt: number;
}

export interface NewCustomProviderInput {
    name: string;
    baseUrl: string;
    protocol: CustomProviderProtocol;
    apiKey?: string;
}

export interface CustomProviderUpdates {
    name?: string;
    baseUrl?: string;
    protocol?: CustomProviderProtocol;
    apiKey?: string;
}
