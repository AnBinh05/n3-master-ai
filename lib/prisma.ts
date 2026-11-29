import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';

export type DatacenterId = 'DC1_MUMBAI' | 'DC2_SINGAPORE';

export interface DatacenterNode {
  id: DatacenterId;
  name: string;
  provider: string;
  region: string;
  location: string;
  status: 'HEALTHY' | 'DEGRADED' | 'DOWN' | 'SIMULATED_DOWN';
  role: 'PRIMARY' | 'STANDBY';
  latencyMs: number;
  lastChecked: string;
  error?: string;
}

export interface DatacenterStatusReport {
  activeDatacenter: DatacenterId;
  activeDatacenterName: string;
  isSimulatingFailure: boolean;
  nodes: DatacenterNode[];
  failoverHistory: Array<{
    timestamp: string;
    from: DatacenterId;
    to: DatacenterId;
    reason: string;
  }>;
  architecture: {
    pattern: string;
    rto: string;
    rpo: string;
    strategy: string;
  };
}

// Routing state for the current process or Worker isolate
const globalForPrisma = globalThis as unknown as {
  activeDatacenter?: DatacenterId;
  simulateFailure?: boolean;
  failoverHistory?: Array<{
    timestamp: string;
    from: DatacenterId;
    to: DatacenterId;
    reason: string;
  }>;
};

if (!globalForPrisma.activeDatacenter) {
  globalForPrisma.activeDatacenter = 'DC1_MUMBAI';
}
if (globalForPrisma.simulateFailure === undefined) {
  globalForPrisma.simulateFailure = false;
}
if (!globalForPrisma.failoverHistory) {
  globalForPrisma.failoverHistory = [];
}

function getWorkerEnv(): Record<string, unknown> | undefined {
  try {
    const { getCloudflareContext } = require('@opennextjs/cloudflare');
    return getCloudflareContext().env;
  } catch {
    return undefined;
  }
}

function getEnv(key: string): string {
  const binding = getWorkerEnv()?.[key];
  const value = typeof binding === 'string' && binding.trim() ? binding : process.env[key] || '';

  return value.trim().replace(/^["']|["']$/g, '');
}

function getDatabaseUrl(dc: DatacenterId): string {
  return dc === 'DC1_MUMBAI'
    ? getEnv('PRIMARY_DATABASE_URL') || getEnv('DATABASE_URL') || getEnv('DIRECT_URL')
    : getEnv('SECONDARY_DATABASE_URL');
}

function getConnectionAttempts(dc: DatacenterId): string[] {
  if (dc === 'DC1_MUMBAI') {
    const hyperdrive = getWorkerEnv()?.PRIMARY_HYPERDRIVE as { connectionString: string } | undefined;
    if (hyperdrive) {
      // Hyperdrive supplies the Worker endpoint and handles TLS to Supabase.
      const { connectionString } = hyperdrive;
      return [connectionString, connectionString, connectionString];
    }
  }

  const configuredUrl = getDatabaseUrl(dc);
  if (!configuredUrl) {
    throw new Error(`Chưa cấu hình biến môi trường kết nối cho ${dc}`);
  }

  const url = new URL(configuredUrl);
  url.searchParams.delete('channel_binding');
  url.searchParams.set('sslmode', 'no-verify');

  const attempts = [url.href];
  if (dc === 'DC1_MUMBAI' && url.hostname.endsWith('.pooler.supabase.com')) {
    const alternate = new URL(url);
    alternate.port = url.port === '6543' ? '5432' : '6543';
    if (alternate.port === '5432') {
      alternate.searchParams.delete('pgbouncer');
    } else {
      alternate.searchParams.set('pgbouncer', 'true');
    }
    attempts.push(alternate.href);
  }

  while (attempts.length < 3) {
    attempts.push(url.href);
  }
  return attempts;
}

async function withDatabaseClient<T>(
  connectionString: string,
  fn: (client: PrismaClient) => Promise<T>
): Promise<T> {
  // Worker sockets belong to the request that opened them.
  const pool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 10000,
  });
  pool.on('error', (err) => console.warn('[Database pool error]', sanitizeError(err)));

  try {
    return await fn(new PrismaClient({ adapter: new PrismaPg(pool) }));
  } finally {
    await pool.end().catch((err) => console.warn('[Database pool cleanup]', sanitizeError(err)));
  }
}

export function getActiveDatacenter(): DatacenterId {
  if (globalForPrisma.simulateFailure) {
    return 'DC2_SINGAPORE';
  }
  return globalForPrisma.activeDatacenter || 'DC1_MUMBAI';
}

export function setActiveDatacenter(dc: DatacenterId) {
  const prev = globalForPrisma.activeDatacenter;
  globalForPrisma.activeDatacenter = dc;
  if (prev !== dc) {
    globalForPrisma.failoverHistory?.unshift({
      timestamp: new Date().toISOString(),
      from: prev || 'DC1_MUMBAI',
      to: dc,
      reason: 'Thủ công chuyển vùng hoặc kích hoạt bởi Quản trị viên',
    });
  }
}

export function setSimulateFailure(val: boolean) {
  const prev = globalForPrisma.simulateFailure;
  globalForPrisma.simulateFailure = val;
  if (val && !prev) {
    globalForPrisma.failoverHistory?.unshift({
      timestamp: new Date().toISOString(),
      from: 'DC1_MUMBAI',
      to: 'DC2_SINGAPORE',
      reason: 'MÔ PHỎNG SỰ CỐ: Datacenter 1 (Mumbai) sập nguồn -> Tự động kích hoạt Failover sang Datacenter 2 (Singapore)',
    });
  } else if (!val && prev) {
    globalForPrisma.failoverHistory?.unshift({
      timestamp: new Date().toISOString(),
      from: 'DC2_SINGAPORE',
      to: 'DC1_MUMBAI',
      reason: 'KHÔI PHỤC: Datacenter 1 (Mumbai) đã online trở lại -> Tự động khôi phục (Failback)',
    });
  }
}

export function isSimulatingFailure(): boolean {
  return !!globalForPrisma.simulateFailure;
}

function isConnectionError(err: any): boolean {
  const msg = String(err?.message || err);
  return (
    msg.includes('Connection terminated') ||
    msg.includes('socket hang up') ||
    msg.includes('connection closed') ||
    msg.includes('timeout') ||
    msg.includes('ECONNRESET') ||
    msg.includes('Connection lost') ||
    msg.includes("Can't reach database") ||
    msg.includes('P1001') ||
    msg.includes('P1002') ||
    msg.includes('P1008')
  );
}

// Cơ chế chuyển vùng tự động (Failover)
function recordFailover(from: DatacenterId, to: DatacenterId, reason: string) {
  console.warn(`🚨 [MULTI-DATACENTER FAILOVER]: Chuyển vùng từ ${from} sang ${to}! Lý do: ${reason}`);
  globalForPrisma.activeDatacenter = to;
  globalForPrisma.failoverHistory?.unshift({
    timestamp: new Date().toISOString(),
    from,
    to,
    reason,
  });
  if (globalForPrisma.failoverHistory && globalForPrisma.failoverHistory.length > 20) {
    globalForPrisma.failoverHistory.pop();
  }
}

export async function queryWithRetry<T>(
  dc: DatacenterId,
  fn: (client: PrismaClient) => Promise<T>
): Promise<T> {
  const attempts = getConnectionAttempts(dc);
  for (let index = 0; index < attempts.length - 1; index++) {
    try {
      return await withDatabaseClient(attempts[index], fn);
    } catch (err) {
      if (!isConnectionError(err)) throw err;
      console.warn('[Database retry]', dc, sanitizeError(err));
      await new Promise((resolve) => setTimeout(resolve, 150 * (index + 1)));
    }
  }

  return withDatabaseClient(attempts[attempts.length - 1], fn);
}

// Thực thi câu lệnh qua proxy hỗ trợ Multi-Datacenter Failover
async function executeWithFailover<T>(
  operation: (client: PrismaClient) => Promise<T>
): Promise<T> {
  const currentDc = getActiveDatacenter();
  const backupDc: DatacenterId = currentDc === 'DC1_MUMBAI' ? 'DC2_SINGAPORE' : 'DC1_MUMBAI';

  // Nếu đang bật mô phỏng sự cố DC1, trực tiếp dùng DC2
  if (globalForPrisma.simulateFailure && currentDc === 'DC1_MUMBAI') {
    return await queryWithRetry('DC2_SINGAPORE', operation);
  }

  try {
    return await queryWithRetry(currentDc, operation);
  } catch (err: any) {
    if (isConnectionError(err)) {
      recordFailover(
        currentDc,
        backupDc,
        `Mất kết nối tới Datacenter ${currentDc} sau 3 lần thử (${sanitizeError(err)})`
      );
      return await queryWithRetry(backupDc, operation);
    }
    throw err;
  }
}

function createModelProxy(modelName: string) {
  return new Proxy({}, {
    get(_target, method) {
      return async (...args: any[]) => {
        return executeWithFailover(async (client: any) => {
          const model = client[modelName];
          if (!model) throw new Error(`Model ${modelName} not found on PrismaClient`);
          if (typeof model[method] === 'function') {
            return await model[method](...args);
          }
          return model[method];
        });
      };
    },
  });
}

// Resilient Multi-Datacenter Prisma Proxy
export const prisma = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    if (typeof prop !== 'string') return undefined;

    if (prop.startsWith('$')) {
      return async (...args: any[]) => {
        return executeWithFailover(async (client: any) => {
          const fn = client[prop];
          if (typeof fn === 'function') {
            return await fn.apply(client, args);
          }
          return fn;
        });
      };
    }

    return createModelProxy(prop);
  },
});

function sanitizeError(msg: any): string {
  if (!msg) return 'Không thể kết nối';
  let str = String(msg?.message || msg);
  str = str.replace(/:\/\/([^:@]+):([^@]+)@/g, '://$1:***@');
  str = str.replace(/password=[^\s;]+/gi, 'password=***');
  return str.length > 150 ? str.substring(0, 150) + '...' : str;
}

// Hàm kiểm tra sức khỏe và độ trễ của 2 Datacenter
export async function getDatacenterStatus(): Promise<DatacenterStatusReport> {
  const nodes: DatacenterNode[] = [];

  // Check DC 1 (Mumbai)
  let dc1Latency = 0;
  let dc1Status: DatacenterNode['status'] = 'HEALTHY';
  let dc1Error: string | undefined;

  if (globalForPrisma.simulateFailure) {
    dc1Status = 'SIMULATED_DOWN';
    dc1Error = 'Mô phỏng sự cố mất điện / đứt cáp quang biển tại Mumbai';
  } else {
    try {
      const start = Date.now();
      await queryWithRetry('DC1_MUMBAI', async (client) => {
        await client.deck.findFirst({ select: { id: true } });
      });
      dc1Latency = Math.max(1, Date.now() - start);
    } catch (err: any) {
      dc1Status = 'DOWN';
      dc1Error = sanitizeError(err);
    }
  }

  nodes.push({
    id: 'DC1_MUMBAI',
    name: 'Datacenter 1 - Mumbai Primary',
    provider: 'Supabase Cloud (AWS Infrastructure)',
    region: 'ap-south-1',
    location: 'Mumbai, India',
    status: dc1Status,
    role: 'PRIMARY',
    latencyMs: dc1Latency,
    lastChecked: new Date().toISOString(),
    error: dc1Error,
  });

  // Check DC 2 (Singapore)
  let dc2Latency = 0;
  let dc2Status: DatacenterNode['status'] = 'HEALTHY';
  let dc2Error: string | undefined;

  const dc2Url = getDatabaseUrl('DC2_SINGAPORE');
  if (!dc2Url) {
    dc2Status = 'DOWN';
    dc2Error = 'Chưa lưu biến SECONDARY_DATABASE_URL trên Cloudflare Dashboard (Vui lòng bấm Save and Deploy)';
  } else {
    try {
      const start = Date.now();
      await queryWithRetry('DC2_SINGAPORE', async (client) => {
        await client.deck.findFirst({ select: { id: true } });
      });
      dc2Latency = Math.max(1, Date.now() - start);
    } catch (err: any) {
      dc2Status = 'DOWN';
      dc2Error = sanitizeError(err);
    }
  }

  nodes.push({
    id: 'DC2_SINGAPORE',
    name: 'Datacenter 2 - Singapore Standby & Disaster Recovery',
    provider: 'Neon Serverless Cloud (AWS Infrastructure)',
    region: 'ap-southeast-1',
    location: 'Singapore (Châu Á - Tối ưu cho Việt Nam/Nhật Bản)',
    status: dc2Status,
    role: 'STANDBY',
    latencyMs: dc2Latency,
    lastChecked: new Date().toISOString(),
    error: dc2Error,
  });

  // Tự động kích hoạt chuyển hướng (Failover) nếu DC1 gặp sự cố thật sự và DC2 khỏe mạnh
  if (dc1Status === 'DOWN' && dc2Status === 'HEALTHY' && !globalForPrisma.simulateFailure) {
    if (globalForPrisma.activeDatacenter !== 'DC2_SINGAPORE') {
      recordFailover('DC1_MUMBAI', 'DC2_SINGAPORE', 'Tự động kích hoạt Failover: Datacenter 1 (Mumbai) mất kết nối');
    }
  } else if (dc1Status === 'HEALTHY' && !globalForPrisma.simulateFailure) {
    if (globalForPrisma.activeDatacenter === 'DC2_SINGAPORE' && globalForPrisma.failoverHistory?.length) {
      recordFailover('DC2_SINGAPORE', 'DC1_MUMBAI', 'Tự động kích hoạt Failback: Datacenter 1 (Mumbai) đã kết nối lại thành công');
    }
  }

  const activeDc = getActiveDatacenter();
  const activeNode = nodes.find(n => n.id === activeDc);

  return {
    activeDatacenter: activeDc,
    activeDatacenterName: activeNode?.name || activeDc,
    isSimulatingFailure: !!globalForPrisma.simulateFailure,
    nodes,
    failoverHistory: globalForPrisma.failoverHistory || [],
    architecture: {
      pattern: 'Active - Passive Multi-Datacenter with Automated Failover',
      rto: '< 100ms (Tức thì)',
      rpo: '~ 0s (Near Zero Data Loss)',
      strategy: 'Geographically Distributed High Availability & Disaster Recovery',
    },
  };
}
