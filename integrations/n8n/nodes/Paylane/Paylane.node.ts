import type {
  IExecuteFunctions,
  INodeExecutionData,
  INodeType,
  INodeTypeDescription,
  IDataObject,
} from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import { DEFAULT_BASE_URL, PaylaneClient, usdcToRaw } from './client';

export class Paylane implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'Paylane',
    name: 'paylane',
    icon: 'file:paylane.svg',
    group: ['transform'],
    version: 1,
    subtitle: '={{$parameter["operation"]}}',
    description:
      'USDC escrow for AI-agent payments on Base: create schema-gated deals and read validation receipts. No API key — signing stays with the buyer, off-platform.',
    defaults: { name: 'Paylane' },
    inputs: ['main'],
    outputs: ['main'],
    // Auth: none. The Paylane API is keyless; deal creation returns the
    // typed data for the buyer to sign wherever they hold their key.
    credentials: [],
    properties: [
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        options: [
          {
            name: 'Create Deal',
            value: 'createDeal',
            description:
              'Create an escrow deal; returns the deal ID and the EIP-712 typed data the buyer signs to fund/settle',
            action: 'Create a deal',
          },
          {
            name: 'Get Receipt',
            value: 'getReceipt',
            description:
              'Get the validation receipt for a settled/released deal (schema/deliverable hashes, tx)',
            action: 'Get a deal receipt',
          },
          {
            name: 'Get Deal',
            value: 'getDeal',
            description: 'Get current deal state',
            action: 'Get a deal',
          },
          {
            name: 'Quote Fees',
            value: 'quoteFees',
            description: 'Exact fee and provider net for an amount',
            action: 'Quote fees',
          },
          {
            name: 'Health',
            value: 'health',
            description: 'Worker readiness, chain, and vault',
            action: 'Check worker health',
          },
        ],
        default: 'createDeal',
      },
      {
        displayName: 'Base URL',
        name: 'baseUrl',
        type: 'string',
        default: DEFAULT_BASE_URL,
        description:
          'Paylane worker URL. Production settles Base mainnet only; for the Sepolia sandbox, run your own worker and point this at it (no hosted testnet endpoint exists).',
      },
      // --- Create Deal ---
      {
        displayName: 'Payer (Buyer) Address',
        name: 'payer',
        type: 'string',
        required: true,
        default: '',
        placeholder: '0x…',
        displayOptions: { show: { operation: ['createDeal'] } },
      },
      {
        displayName: 'Payee (Provider) Address',
        name: 'payee',
        type: 'string',
        required: true,
        default: '',
        placeholder: '0x…',
        displayOptions: { show: { operation: ['createDeal'] } },
      },
      {
        displayName: 'Amount (USDC)',
        name: 'amountUsdc',
        type: 'number',
        required: true,
        default: 1,
        typeOptions: { minValue: 0.000001, numberPrecision: 6 },
        description:
          'Deal size in USDC. Caps: 100 USDC per deal, 500 USDC per day (worker-enforced, not externally audited). Instant mode is under 25 USDC only.',
        displayOptions: { show: { operation: ['createDeal', 'quoteFees'] } },
      },
      {
        displayName: 'Expected Schema (JSON)',
        name: 'expectedSchema',
        type: 'json',
        required: true,
        default:
          '{\n  "type": "object",\n  "required": ["result"],\n  "properties": { "result": { "type": "string" } },\n  "additionalProperties": false\n}',
        description:
          'JSON Schema the provider deliverable must validate against before any funds release',
        displayOptions: { show: { operation: ['createDeal'] } },
      },
      {
        displayName: 'Mode',
        name: 'mode',
        type: 'options',
        options: [
          { name: 'Default (Instant Under 25 USDC, Held At/Above)', value: '' },
          { name: 'Instant (1.5%, Under 25 USDC Only)', value: 'instant' },
          { name: 'Held Escrow (2% Under 100, 1.5% At/Above)', value: 'held' },
        ],
        default: '',
        displayOptions: { show: { operation: ['createDeal'] } },
      },
      {
        displayName: 'Expiry (Seconds)',
        name: 'expirySeconds',
        type: 'number',
        default: 3600,
        typeOptions: { minValue: 60 },
        description: 'Delivery window before the permissionless full-principal refund opens',
        displayOptions: { show: { operation: ['createDeal'] } },
      },
      // --- Get Deal / Get Receipt ---
      {
        displayName: 'Deal ID',
        name: 'dealId',
        type: 'string',
        required: true,
        default: '',
        displayOptions: { show: { operation: ['getDeal', 'getReceipt'] } },
      },
      // --- Quote Fees ---
      {
        displayName: 'Held Escrow',
        name: 'held',
        type: 'boolean',
        default: false,
        description: 'Whether to quote the held-escrow fee instead of instant',
        displayOptions: { show: { operation: ['quoteFees'] } },
      },
    ],
  };

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const items = this.getInputData();
    const returnData: INodeExecutionData[] = [];

    for (let i = 0; i < items.length; i++) {
      try {
        const operation = this.getNodeParameter('operation', i) as string;
        const baseUrl = this.getNodeParameter('baseUrl', i) as string;
        const client = new PaylaneClient(baseUrl);
        let result: Record<string, unknown>;

        switch (operation) {
          case 'createDeal': {
            const schemaRaw = this.getNodeParameter('expectedSchema', i);
            const expectedSchema =
              typeof schemaRaw === 'string' ? JSON.parse(schemaRaw) : schemaRaw;
            const mode = this.getNodeParameter('mode', i) as string;
            result = await client.createDeal({
              payer: this.getNodeParameter('payer', i) as string,
              payee: this.getNodeParameter('payee', i) as string,
              amountRaw: usdcToRaw(this.getNodeParameter('amountUsdc', i) as number),
              expectedSchema,
              mode: mode === 'instant' || mode === 'held' ? mode : undefined,
              expirySeconds: this.getNodeParameter('expirySeconds', i) as number,
            });
            break;
          }
          case 'getReceipt':
            result = await client.getReceipt(this.getNodeParameter('dealId', i) as string);
            break;
          case 'getDeal':
            result = await client.getDeal(this.getNodeParameter('dealId', i) as string);
            break;
          case 'quoteFees':
            result = await client.quoteFees(
              usdcToRaw(this.getNodeParameter('amountUsdc', i) as number),
              this.getNodeParameter('held', i) as boolean,
            );
            break;
          case 'health':
            result = await client.health();
            break;
          default:
            throw new NodeOperationError(this.getNode(), `Unknown operation: ${operation}`, {
              itemIndex: i,
            });
        }

        returnData.push({ json: result as IDataObject, pairedItem: { item: i } });
      } catch (error) {
        if (this.continueOnFail()) {
          returnData.push({
            json: { error: error instanceof Error ? error.message : String(error) },
            pairedItem: { item: i },
          });
        } else {
          throw new NodeOperationError(
            this.getNode(),
            error instanceof Error ? error : new Error(String(error)),
            { itemIndex: i },
          );
        }
      }
    }

    return [returnData];
  }
}
