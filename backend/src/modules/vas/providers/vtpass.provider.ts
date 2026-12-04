import axios, { AxiosInstance } from 'axios';
import { VASTransactionStatus } from '@prisma/client';
import { logger } from '../../../config/logger';
import {
  NetworkMetadata,
  NormalizedDataPlan,
  AirtimePurchaseParams,
  DataPurchaseParams,
  ProviderPurchaseResult,
  RequeryResult,
  ProviderBalanceResult,
  NetworkName,
} from '../vas.types';
import { IVASProvider } from './provider.interface';

export interface VTPassEnvironmentVerification {
  baseUrl: string;
  environment: string;
  productionEndpointsDisabled: boolean;
  vars: {
    VTPASS_BASE_URL: { present: boolean; value: string; isSandbox: boolean };
    VTPASS_API_KEY: { present: boolean; configured: boolean };
    VTPASS_PUBLIC_KEY: { present: boolean; configured: boolean };
    VTPASS_SECRET_KEY: { present: boolean; configured: boolean };
    VTPASS_ENVIRONMENT: { present: boolean; value: string; isSandbox: boolean };
  };
  getHeadersReady: boolean;
  postHeadersReady: boolean;
}

const VTPASS_SANDBOX_BASE_URL = 'https://sandbox.vtpass.com/api';
const VTPASS_PRODUCTION_BASE_URL = 'https://vtpass.com/api';
const PLACEHOLDER_VALUES = new Set([
  'your_vtpass_api_key',
  'your_vtpass_public_key',
  'your_vtpass_secret_key',
  'changeme',
  'replace_me',
]);

export class VTPassProvider implements IVASProvider {
  readonly providerName = 'VTPASS';
  private client: AxiosInstance;
  private baseUrl: string;
  private apiKey: string;
  private secretKey: string;
  private publicKey: string;
  private environment: string;

  constructor() {
    const resolved = VTPassProvider.resolveSandboxConfig(
      process.env.VTPASS_BASE_URL,
      process.env.VTPASS_ENVIRONMENT
    );
    this.baseUrl = resolved.baseUrl;
    this.environment = resolved.environment;
    this.apiKey = VTPassProvider.cleanCredential(process.env.VTPASS_API_KEY);
    this.secretKey = VTPassProvider.cleanCredential(process.env.VTPASS_SECRET_KEY);
    this.publicKey = VTPassProvider.cleanCredential(process.env.VTPASS_PUBLIC_KEY);

    this.client = axios.create({
      baseURL: this.baseUrl,
      timeout: 30000, // 30s timeout per VTpass guidelines
      headers: {
        'Content-Type': 'application/json',
      },
    });

    // Security safeguard: strip credential headers from any AxiosError before it can be logged
    this.client.interceptors.response.use(
      (response) => response,
      (error) => {
        if (error?.config?.headers) {
          for (const headerKey of Object.keys(error.config.headers)) {
            if (/^(api-key|public-key|secret-key|authorization)$/i.test(headerKey)) {
              error.config.headers[headerKey] = '[REDACTED]';
            }
          }
        }
        if (error?.request) {
          delete error.request;
        }
        return Promise.reject(error);
      }
    );
  }

  /**
   * Sanitizes a credential string read from process.env (strips quotes/whitespace and rejects placeholders)
   */
  private static cleanCredential(raw?: string): string {
    if (!raw) return '';
    const cleaned = raw.trim().replace(/^["']|["']$/g, '').trim();
    if (!cleaned || PLACEHOLDER_VALUES.has(cleaned.toLowerCase())) {
      return '';
    }
    return cleaned;
  }

  /**
   * Returns true ONLY when offline mock simulation is explicitly opted-in outside production.
   * Production MUST NEVER silently simulate a provider purchase or verification.
   */
  static isMockSimulationAllowed(): boolean {
    if (process.env.NODE_ENV === 'production') {
      return false;
    }
    if (process.env.VTPASS_STRICT_LIVE === 'true') {
      return false;
    }
    return process.env.VTPASS_ALLOW_MOCK_SIMULATION === 'true';
  }

  /**
   * Resolves VTpass baseUrl and environment with a strict sandbox-by-default guard.
   * Production endpoints (https://vtpass.com/api) are blocked unless VTPASS_ALLOW_PRODUCTION='true'
   * is explicitly configured alongside VTPASS_ENVIRONMENT='production'.
   */
  static resolveSandboxConfig(
    rawBaseUrl?: string,
    rawEnv?: string
  ): { baseUrl: string; environment: 'sandbox' | 'production'; blockedProductionAttempt: boolean } {
    const cleanedUrl = (rawBaseUrl || VTPASS_SANDBOX_BASE_URL)
      .trim()
      .replace(/^["']|["']$/g, '')
      .replace(/\/+$/, '');
    const cleanedEnv = (rawEnv || 'sandbox')
      .trim()
      .replace(/^["']|["']$/g, '')
      .toLowerCase();

    const allowProduction = process.env.VTPASS_ALLOW_PRODUCTION === 'true';
    const isProductionUrl = cleanedUrl.toLowerCase() === VTPASS_PRODUCTION_BASE_URL;
    const isProductionEnv = cleanedEnv === 'production';

    if (allowProduction && isProductionUrl && isProductionEnv) {
      return {
        baseUrl: VTPASS_PRODUCTION_BASE_URL,
        environment: 'production',
        blockedProductionAttempt: false,
      };
    }

    const isSandboxUrl = cleanedUrl.toLowerCase() === VTPASS_SANDBOX_BASE_URL;
    const isSandboxEnv = cleanedEnv === 'sandbox';

    if (!isSandboxUrl || !isSandboxEnv) {
      logger.warn(
        `VTpass production endpoint guard triggered: blocking non-sandbox config (url=${cleanedUrl}, env=${cleanedEnv}, allowProduction=${allowProduction}) and enforcing ${VTPASS_SANDBOX_BASE_URL} [sandbox].`
      );
      return {
        baseUrl: VTPASS_SANDBOX_BASE_URL,
        environment: 'sandbox',
        blockedProductionAttempt: true,
      };
    }

    return {
      baseUrl: VTPASS_SANDBOX_BASE_URL,
      environment: 'sandbox',
      blockedProductionAttempt: false,
    };
  }

  /**
   * Refreshes credentials from process.env so runtime updates are always respected
   */
  private refreshCredentials(): { apiKey: string; publicKey: string; secretKey: string } {
    const resolved = VTPassProvider.resolveSandboxConfig(
      process.env.VTPASS_BASE_URL,
      process.env.VTPASS_ENVIRONMENT
    );
    this.baseUrl = resolved.baseUrl;
    this.environment = resolved.environment;
    this.client.defaults.baseURL = this.baseUrl;

    this.apiKey = VTPassProvider.cleanCredential(process.env.VTPASS_API_KEY);
    this.publicKey = VTPassProvider.cleanCredential(process.env.VTPASS_PUBLIC_KEY);
    this.secretKey = VTPassProvider.cleanCredential(process.env.VTPASS_SECRET_KEY);

    return {
      apiKey: this.apiKey,
      publicKey: this.publicKey,
      secretKey: this.secretKey,
    };
  }

  /**
   * Verifies the 5 VTpass environment variables and confirms credential readiness
   * without ever exposing secret values.
   */
  verifyEnvironmentConfig(): VTPassEnvironmentVerification {
    const { apiKey, publicKey, secretKey } = this.refreshCredentials();
    const getHeaders = this.getAuthHeaders(false);
    const postHeaders = this.getAuthHeaders(true);

    return {
      baseUrl: this.baseUrl,
      environment: this.environment,
      productionEndpointsDisabled:
        this.baseUrl === VTPASS_SANDBOX_BASE_URL && this.environment === 'sandbox',
      vars: {
        VTPASS_BASE_URL: {
          present: typeof process.env.VTPASS_BASE_URL === 'string' && process.env.VTPASS_BASE_URL.trim().length > 0,
          value: `${this.baseUrl}/`,
          isSandbox: this.baseUrl === VTPASS_SANDBOX_BASE_URL,
        },
        VTPASS_API_KEY: {
          present: typeof process.env.VTPASS_API_KEY === 'string',
          configured: Boolean(apiKey),
        },
        VTPASS_PUBLIC_KEY: {
          present: typeof process.env.VTPASS_PUBLIC_KEY === 'string',
          configured: Boolean(publicKey),
        },
        VTPASS_SECRET_KEY: {
          present: typeof process.env.VTPASS_SECRET_KEY === 'string',
          configured: Boolean(secretKey),
        },
        VTPASS_ENVIRONMENT: {
          present: typeof process.env.VTPASS_ENVIRONMENT === 'string' && process.env.VTPASS_ENVIRONMENT.trim().length > 0,
          value: this.environment,
          isSandbox: this.environment === 'sandbox',
        },
      },
      getHeadersReady: Boolean(getHeaders['api-key'] && getHeaders['public-key'] && !getHeaders['secret-key']),
      postHeadersReady: Boolean(postHeaders['api-key'] && postHeaders['secret-key'] && !postHeaders['public-key']),
    };
  }

  private getAuthHeaders(includeSecret = true): Record<string, string> {
    const { apiKey, publicKey, secretKey } = this.refreshCredentials();
    const headers: Record<string, string> = {};
    if (apiKey) {
      headers['api-key'] = apiKey;
    }
    if (includeSecret) {
      // POST requests require api-key and secret-key
      if (secretKey) {
        headers['secret-key'] = secretKey;
      }
    } else {
      // GET requests require api-key and public-key
      if (publicKey) {
        headers['public-key'] = publicKey;
      }
    }
    return headers;
  }

  /**
   * Generates a VTpass compliant request_id in Africa/Lagos (GMT+1) time:
   * Format: YYYYMMDDHHmm (Africa/Lagos) + random alphanumeric string (minimum 8 chars)
   */
  generateRequestId(): string {
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Africa/Lagos',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const parts = formatter.formatToParts(new Date());
    const partMap: Record<string, string> = {};
    for (const part of parts) {
      partMap[part.type] = part.value;
    }
    const timestamp = `${partMap.year}${partMap.month}${partMap.day}${partMap.hour}${partMap.minute}`;
    const randomSuffix = Math.random().toString(36).substring(2, 10) + Date.now().toString(36).substring(4);
    return `${timestamp}${randomSuffix}`;
  }

  /**
   * Queries VTpass read-only service catalogue (GET /services?identifier=airtime|data)
   */
  async getServiceCatalogue(identifier: 'airtime' | 'data'): Promise<any[]> {
    try {
      const res = await this.client.get(`/services?identifier=${encodeURIComponent(identifier)}`, {
        headers: this.getAuthHeaders(false),
      });
      const data = res.data;
      if (data?.response_description !== '000' || !Array.isArray(data?.content)) {
        throw new Error(`Unexpected VTpass catalogue response: ${data?.response_description || 'UNKNOWN'}`);
      }
      return data.content;
    } catch (error: any) {
      const status = error.response?.status;
      const safeMsg = `VTpass service catalogue error (${identifier}) [HTTP ${status || 'NETWORK_ERR'}]: ${error.message}`;
      logger.error(safeMsg);
      throw new Error(safeMsg);
    }
  }

  /**
   * Returns authoritative telecom network service configurations for VTpass
   */
  async getNetworks(): Promise<NetworkMetadata[]> {
    return [
      {
        id: 'MTN',
        name: 'MTN Nigeria',
        airtimeServiceId: 'mtn',
        dataServiceId: 'mtn-data',
        smeDataServiceId: 'mtn-sme-data',
        brandColor: '#FFCC00',
        minAirtime: 50,
        maxAirtime: 50000,
        isActive: true,
      },
      {
        id: 'AIRTEL',
        name: 'Airtel Nigeria',
        airtimeServiceId: 'airtel',
        dataServiceId: 'airtel-data',
        brandColor: '#E60000',
        minAirtime: 50,
        maxAirtime: 50000,
        isActive: true,
      },
      {
        id: 'GLO',
        name: 'Globacom (Glo)',
        airtimeServiceId: 'glo',
        dataServiceId: 'glo-data',
        smeDataServiceId: 'glo-sme-data',
        brandColor: '#2EB82E',
        minAirtime: 50,
        maxAirtime: 50000,
        isActive: true,
      },
      {
        id: '9MOBILE',
        name: '9mobile',
        airtimeServiceId: 'etisalat',
        dataServiceId: 'etisalat-data',
        brandColor: '#005C29',
        minAirtime: 50,
        maxAirtime: 50000,
        isActive: true,
      },
    ];
  }

  /**
   * Retrieves live data variations from VTpass product catalogue
   */
  async getDataPlans(network: NetworkName): Promise<NormalizedDataPlan[]> {
    const networks = await this.getNetworks();
    const netConfig = networks.find((n) => n.id === network);
    if (!netConfig) {
      throw new Error(`Unsupported network: ${network}`);
    }

    const serviceId = netConfig.dataServiceId;

    try {
      const res = await this.client.get(`/service-variations?serviceID=${serviceId}`, {
        headers: this.getAuthHeaders(false),
      });

      const data = res.data;
      const rawVariations = data?.content?.variations || data?.content?.varations;
      if (data?.response_description !== '000' || !Array.isArray(rawVariations)) {
        logger.warn(`VTpass returned non-000 for ${serviceId}: ${data?.response_description}`);
        return this.getFallbackPlans(network, serviceId);
      }

      return rawVariations.map((v: any) => {
        const cost = Number(v.variation_amount || 0);
        return {
          network,
          serviceId,
          variationCode: v.variation_code,
          name: v.name,
          dataAllowance: this.extractDataAllowance(v.name),
          validity: this.extractValidity(v.name),
          providerCost: cost,
          sellingPrice: cost, // Base selling price (pricing service applies margins)
          isActive: true,
        };
      });
    } catch (error: any) {
      logger.error(`Failed to fetch live VTpass data plans for ${network}: ${error.message}`);
      return this.getFallbackPlans(network, serviceId);
    }
  }

  /**
   * Executes an airtime recharge request to VTpass
   */
  async purchaseAirtime(params: AirtimePurchaseParams): Promise<ProviderPurchaseResult> {
    const networks = await this.getNetworks();
    const netConfig = networks.find((n) => n.id === params.network);
    if (!netConfig) {
      throw new Error(`Invalid network: ${params.network}`);
    }

    const serviceID = netConfig.airtimeServiceId;
    const payload = {
      request_id: params.requestId,
      serviceID,
      billersCode: params.recipientPhone,
      amount: params.amount,
      phone: params.customerPhone || params.recipientPhone,
    };

    logger.info(`Submitting VTpass Airtime purchase [${params.requestId}]: ${params.network} ₦${params.amount} to ${params.recipientPhone}`);

    try {
      const { apiKey, secretKey } = this.refreshCredentials();
      if (!apiKey || !secretKey) {
        if (VTPassProvider.isMockSimulationAllowed()) {
          return this.simulateSandboxPurchase(params.requestId, params.amount);
        }
        if (process.env.VTPASS_STRICT_LIVE !== 'true') {
          logger.error(`VTpass Airtime Purchase aborted [${params.requestId}]: missing API credentials (fail-closed).`);
          return {
            providerName: this.providerName,
            providerReference: params.requestId,
            status: VASTransactionStatus.FAILED,
            responseCode: 'MISSING_PROVIDER_CREDENTIALS',
            responseMessage: 'VTpass API credentials are not configured. Purchase aborted without debit.',
            providerCost: params.amount,
            rawPayload: { error: 'MISSING_PROVIDER_CREDENTIALS' },
          };
        }
      }

      const res = await this.client.post('/pay', payload, {
        headers: this.getAuthHeaders(true),
      });

      const data = res.data;
      return this.normalizeProviderResponse(params.requestId, data, params.amount);
    } catch (err: any) {
      const httpStatus = err.response?.status;
      if (httpStatus === 401 || httpStatus === 403) {
        logger.error(`VTpass Airtime API Authentication Error [${params.requestId}]: HTTP ${httpStatus} Invalid Credentials`);
        return {
          providerName: this.providerName,
          providerReference: params.requestId,
          status: VASTransactionStatus.FAILED,
          responseCode: `HTTP_${httpStatus}_AUTH_ERROR`,
          responseMessage: 'VTpass authentication failed (Invalid or missing API credentials)',
          providerCost: params.amount,
          rawPayload: { httpStatus, error: 'Invalid Credentials' },
        };
      }

      logger.error(`VTpass Airtime API Network/Timeout Error [${params.requestId}]: ${err.message}`);
      // Under network error/timeout, do NOT declare failed! Set PENDING to trigger requery.
      return {
        providerName: this.providerName,
        providerReference: params.requestId,
        status: VASTransactionStatus.PENDING,
        responseCode: 'TIMEOUT_OR_NETWORK_ERROR',
        responseMessage: err.message || 'Network timeout communicating with VTpass',
        providerCost: params.amount,
        rawPayload: { error: err.message },
      };
    }
  }

  /**
   * Executes a mobile data purchase request to VTpass
   */
  async purchaseData(params: DataPurchaseParams): Promise<ProviderPurchaseResult> {
    const payload = {
      request_id: params.requestId,
      serviceID: params.serviceId,
      billersCode: params.recipientPhone,
      variation_code: params.variationCode,
      amount: params.amount,
      phone: params.customerPhone || params.recipientPhone,
    };

    logger.info(`Submitting VTpass Data purchase [${params.requestId}]: ${params.network} plan ${params.variationCode} to ${params.recipientPhone}`);

    try {
      const { apiKey, secretKey } = this.refreshCredentials();
      if (!apiKey || !secretKey) {
        if (VTPassProvider.isMockSimulationAllowed()) {
          return this.simulateSandboxPurchase(params.requestId, params.amount);
        }
        if (process.env.VTPASS_STRICT_LIVE !== 'true') {
          logger.error(`VTpass Data Purchase aborted [${params.requestId}]: missing API credentials (fail-closed).`);
          return {
            providerName: this.providerName,
            providerReference: params.requestId,
            status: VASTransactionStatus.FAILED,
            responseCode: 'MISSING_PROVIDER_CREDENTIALS',
            responseMessage: 'VTpass API credentials are not configured. Purchase aborted without debit.',
            providerCost: params.amount,
            rawPayload: { error: 'MISSING_PROVIDER_CREDENTIALS' },
          };
        }
      }

      const res = await this.client.post('/pay', payload, {
        headers: this.getAuthHeaders(true),
      });

      const data = res.data;
      return this.normalizeProviderResponse(params.requestId, data, params.amount);
    } catch (err: any) {
      const httpStatus = err.response?.status;
      if (httpStatus === 401 || httpStatus === 403) {
        logger.error(`VTpass Data API Authentication Error [${params.requestId}]: HTTP ${httpStatus} Invalid Credentials`);
        return {
          providerName: this.providerName,
          providerReference: params.requestId,
          status: VASTransactionStatus.FAILED,
          responseCode: `HTTP_${httpStatus}_AUTH_ERROR`,
          responseMessage: 'VTpass authentication failed (Invalid or missing API credentials)',
          providerCost: params.amount,
          rawPayload: { httpStatus, error: 'Invalid Credentials' },
        };
      }

      logger.error(`VTpass Data API Network/Timeout Error [${params.requestId}]: ${err.message}`);
      return {
        providerName: this.providerName,
        providerReference: params.requestId,
        status: VASTransactionStatus.PENDING,
        responseCode: 'TIMEOUT_OR_NETWORK_ERROR',
        responseMessage: err.message || 'Network timeout communicating with VTpass',
        providerCost: params.amount,
        rawPayload: { error: err.message },
      };
    }
  }

  /**
   * Requery transaction status from VTpass
   */
  async verifyTransaction(providerReference: string): Promise<RequeryResult> {
    try {
      const { apiKey, secretKey } = this.refreshCredentials();
      if (!apiKey || !secretKey) {
        if (VTPassProvider.isMockSimulationAllowed()) {
          return {
            providerReference,
            status: VASTransactionStatus.SUCCESSFUL,
            responseCode: '000',
            responseMessage: 'Sandbox Simulated Success Verification',
            rawPayload: { simulated: true },
          };
        }
        if (process.env.VTPASS_STRICT_LIVE !== 'true') {
          logger.error(`VTpass Requery aborted [${providerReference}]: missing API credentials (fail-closed).`);
          return {
            providerReference,
            status: VASTransactionStatus.REQUIRES_REVIEW,
            responseCode: 'MISSING_PROVIDER_CREDENTIALS',
            responseMessage: 'VTpass API credentials are not configured for requery.',
            rawPayload: { error: 'MISSING_PROVIDER_CREDENTIALS' },
          };
        }
      }

      const res = await this.client.post(
        '/requery',
        { request_id: providerReference },
        { headers: this.getAuthHeaders(true) }
      );

      const data = res.data;
      const code = String(data.code || data.response_description || '');
      const statusDesc = data.content?.transactions?.status?.toLowerCase();

      const definitiveFailureCodes = new Set([
        '011', '012', '013', '014', '015', '016', '017', '018', '019',
        '020', '021', '022', '024', '030', '031', '032', '034', '035', '040', '083', '087',
      ]);

      let mappedStatus: VASTransactionStatus = VASTransactionStatus.PROCESSING;
      if (code === '000' && (statusDesc === 'delivered' || statusDesc === 'successful')) {
        mappedStatus = VASTransactionStatus.SUCCESSFUL;
      } else if (code === '099' || statusDesc === 'pending' || statusDesc === 'processing' || statusDesc === 'initiated') {
        mappedStatus = VASTransactionStatus.PENDING;
      } else if (definitiveFailureCodes.has(code) || statusDesc === 'failed' || statusDesc === 'reversed') {
        mappedStatus = VASTransactionStatus.FAILED;
      }

      return {
        providerReference,
        providerTransactionId: data.content?.transactions?.transactionId || data.transactionId,
        status: mappedStatus,
        responseCode: code || 'UNKNOWN',
        responseMessage: data.response_description || data.content?.transactions?.status || 'Status retrieved',
        rawPayload: data,
      };
    } catch (err: any) {
      const httpStatus = err.response?.status;
      if (httpStatus === 401 || httpStatus === 403) {
        logger.error(`VTpass Requery Authentication Error for [${providerReference}]: HTTP ${httpStatus}`);
      } else {
        logger.error(`VTpass Requery Error for [${providerReference}]: ${err.message}`);
      }
      return {
        providerReference,
        status: VASTransactionStatus.REQUIRES_REVIEW,
        responseCode: httpStatus ? `HTTP_${httpStatus}` : 'REQUERY_ERROR',
        responseMessage: httpStatus === 401 ? 'VTpass authentication failed during requery' : err.message,
        rawPayload: { httpStatus, error: err.message },
      };
    }
  }

  async getTransactionStatus(providerReference: string): Promise<RequeryResult> {
    return this.verifyTransaction(providerReference);
  }

  /**
   * Check floating balance at VTpass (GET /balance uses api-key and public-key)
   */
  async getProviderBalance(): Promise<ProviderBalanceResult> {
    try {
      const { apiKey, publicKey } = this.refreshCredentials();
      if (!apiKey || !publicKey) {
        if (VTPassProvider.isMockSimulationAllowed()) {
          return {
            providerName: this.providerName,
            balance: 250000.0,
            currency: 'NGN',
            environment: this.environment,
          };
        }
        if (process.env.VTPASS_STRICT_LIVE !== 'true') {
          return {
            providerName: this.providerName,
            balance: 0,
            currency: 'NGN',
            environment: this.environment,
          };
        }
      }

      const res = await this.client.get('/balance', {
        headers: this.getAuthHeaders(false),
      });

      const balance = Number(res.data?.contents?.balance || res.data?.balance || 0);
      return {
        providerName: this.providerName,
        balance,
        currency: 'NGN',
        environment: this.environment,
      };
    } catch (err: any) {
      logger.error(`Failed to get VTpass balance: ${err.message}`);
      return {
        providerName: this.providerName,
        balance: 0,
        currency: 'NGN',
        environment: this.environment,
      };
    }
  }

  // --- Internal normalization & helper methods ---

  private normalizeProviderResponse(
    requestId: string,
    data: any,
    fallbackAmount: number
  ): ProviderPurchaseResult {
    const code = String(data.code || data.response_description || '');
    const transaction = data.content?.transactions;
    const providerTxId = transaction?.transactionId || data.transactionId;
    const statusDesc = transaction?.status?.toLowerCase();

    const definitiveFailureCodes = new Set([
      '011', '012', '013', '014', '015', '016', '017', '018', '019',
      '020', '021', '022', '024', '030', '031', '032', '034', '035', '040', '083', '087',
    ]);

    let status: VASTransactionStatus = VASTransactionStatus.PROCESSING;
    if (code === '000' && (statusDesc === 'delivered' || statusDesc === 'successful')) {
      status = VASTransactionStatus.SUCCESSFUL;
    } else if (code === '099' || statusDesc === 'pending' || statusDesc === 'processing' || statusDesc === 'initiated') {
      status = VASTransactionStatus.PENDING;
    } else if (definitiveFailureCodes.has(code) || statusDesc === 'failed' || statusDesc === 'reversed') {
      status = VASTransactionStatus.FAILED;
    } else {
      status = VASTransactionStatus.REQUIRES_REVIEW;
    }

    return {
      providerName: this.providerName,
      providerReference: requestId,
      providerTransactionId: providerTxId ? String(providerTxId) : undefined,
      status,
      responseCode: code,
      responseMessage: data.response_description || transaction?.status || 'Transaction processed',
      providerCost: Number(transaction?.amount || fallbackAmount),
      rawPayload: data,
    };
  }

  private simulateSandboxPurchase(requestId: string, amount: number): ProviderPurchaseResult {
    return {
      providerName: this.providerName,
      providerReference: requestId,
      providerTransactionId: `SIM_VTP_${Date.now()}`,
      status: VASTransactionStatus.SUCCESSFUL,
      responseCode: '000',
      responseMessage: 'TRANSACTION SUCCESSFUL (SANDBOX SIMULATION)',
      providerCost: amount,
      rawPayload: { simulated: true, amount },
    };
  }

  private extractDataAllowance(name: string): string {
    const match = name.match(/(\d+(\.\d+)?\s*(MB|GB|TB))/i);
    return match ? match[0] : '';
  }

  private extractValidity(name: string): string {
    const match = name.match(/(\d+\s*(day|days|month|months|week|weeks|hours|hrs))/i);
    return match ? match[0] : '30 Days';
  }

  private getFallbackPlans(network: NetworkName, serviceId: string): NormalizedDataPlan[] {
    const defaults: Record<NetworkName, { code: string; name: string; amount: number; validity: string }[]> = {
      MTN: [
        { code: 'mtn-10mb-100', name: 'N100 100MB - 24 hrs', amount: 100, validity: '24 hrs' },
        { code: 'mtn-50mb-200', name: 'N200 200MB - 2 days', amount: 200, validity: '2 days' },
        { code: 'mtn-100mb-1000', name: 'N1000 1.5GB - 30 days', amount: 1000, validity: '30 days' },
        { code: 'mtn-20hrs-1500', name: 'N1500 6GB - 7 days', amount: 1500, validity: '7 days' },
        { code: 'mtn-500mb-2000', name: 'N2000 4.5GB - 30 days', amount: 2000, validity: '30 days' },
      ],
      AIRTEL: [
        { code: 'airt-100', name: 'Airtel Data Bundle - 100 Naira - 75MB - 1Day', amount: 99, validity: '1Day' },
        { code: 'airt-1000', name: 'Airtel Data Bundle - 1,000 Naira - 1.5GB - 30 Days', amount: 999, validity: '30 Days' },
        { code: 'airt-1500', name: 'Airtel Data Bundle - 1,500 Naira - 3GB - 30 Days', amount: 1499.01, validity: '30 Days' },
        { code: 'airt-3000', name: 'Airtel Data Bundle - 3,000 Naira - 8GB - 30 Days', amount: 2999.02, validity: '30 Days' },
      ],
      GLO: [
        { code: 'glo100', name: 'Glo Data N100 - 105MB - 2 day', amount: 100, validity: '2 day' },
        { code: 'glo1000', name: 'Glo Data N1000 - 2.5GB - 30 days', amount: 1000, validity: '30 days' },
        { code: 'glo2000', name: 'Glo Data N2000 - 5.8GB - 30 days', amount: 2000, validity: '30 days' },
        { code: 'glo3000', name: 'Glo Data N3000 - 10GB - 30 days', amount: 3000, validity: '30 days' },
      ],
      '9MOBILE': [
        { code: 'eti-100', name: '9mobile Data - 100 Naira - 100MB - 1 day', amount: 100, validity: '1 day' },
        { code: 'eti-1000', name: '9mobile Data - 1000 Naira - 1.5GB - 30 days', amount: 1000, validity: '30 days' },
        { code: 'eti-2000', name: '9mobile Data - 2000 Naira - 4.5GB Data - 30 Days', amount: 2000, validity: '30 Days' },
      ],
    };

    const plans = defaults[network] || [];
    return plans.map((p) => ({
      network,
      serviceId,
      variationCode: p.code,
      name: p.name,
      dataAllowance: this.extractDataAllowance(p.name),
      validity: p.validity,
      providerCost: p.amount,
      sellingPrice: p.amount,
      isActive: true,
    }));
  }
}
