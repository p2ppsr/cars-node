import logger from '../logger';
import { sendThresholdEmail } from './email';
import axios from 'axios';
import db from '../db';
import { meterProject } from '../billing-policy';

// Prometheus URL
const PROMETHEUS_URL = process.env.PROMETHEUS_URL || 'http://prometheus-kube-prometheus-stack-prometheus.monitoring.svc.cluster.local:9090';

// Thresholds at which to send email alerts (sane defaults):
// descending order, from high to negative.
const BILLING_THRESHOLDS = [
    1000000000, 200000000, 30000000, 10000000, 0, -1000000, -20000000, -100000000, -1000000000, -10000000000
];

async function queryPrometheus(query: string): Promise<number> {
    const url = `${PROMETHEUS_URL}/api/v1/query`;
    const params = { query };
    const resp = await axios.get(url, {
        params,
        timeout: 5000,
        maxRedirects: 0,
        maxContentLength: 1024 * 1024,
    });
    if (resp.data.status !== 'success') {
        throw new Error(`Prometheus query failed: ${JSON.stringify(resp.data)}`);
    }
    const result = resp.data.data.result;
    if (result.length === 0) {
        return 0;
    }

    const value = parseFloat(result[0].value[1]);
    if (isNaN(value)) return 0;
    return value;
}

/**
 * Determine which thresholds have been crossed going from oldBalance to newBalance.
 * Returns an array of thresholds that have just been crossed downward.
 */
function getCrossedThresholds(oldBalance: number, newBalance: number, alreadyNotified: number[]): number[] {
    // We only care about thresholds that we have not already notified.
    const relevantThresholds = BILLING_THRESHOLDS.filter(t => !alreadyNotified.includes(t));

    // A threshold is crossed if oldBalance >= threshold and newBalance < threshold
    return relevantThresholds.filter(t => oldBalance >= t && newBalance < t);
}

export async function billProjects() {
    const projects = await db('projects').whereNull('deletion_requested_at').select('*');

    for (const project of projects) {
        const namespace = `cars-project-${project.project_uuid}`;

        try {
            // CPU (CPU cores over last 5m): use rate of cpu_usage_seconds_total
            // This gives CPU usage in CPU-seconds/s. Multiplying by 300s (5m) is implicit in rate.
            // The query returns average CPU cores used (since 1 CPU = 1 second/second usage):
            const cpuQuery = `sum(rate(container_cpu_usage_seconds_total{namespace="${namespace}", image!=""}[5m]))`;
            const cpuCores = await queryPrometheus(cpuQuery);

            // Memory (use working set bytes): average over last 5 minutes
            // memory is a gauge, so we can use avg_over_time
            const memQuery = `avg_over_time(container_memory_working_set_bytes{namespace="${namespace}", image!=""}[5m])`;
            const memoryBytes = await queryPrometheus(memQuery);

            // Network (sum of rx+tx over last 5m)
            // Use increase(...) over 5m and sum them
            const netQuery = `sum(increase(container_network_receive_bytes_total{namespace="${namespace}", image!=""}[5m]) + increase(container_network_transmit_bytes_total{namespace="${namespace}", image!=""}[5m]))`;
            const networkBytes = await queryPrometheus(netQuery);

            // Disk usage: If we have PVCs, kubelet_volume_stats_used_bytes will be available.
            // We take average usage over 5m:
            const diskQuery = `avg_over_time(kubelet_volume_stats_used_bytes{namespace="${namespace}"}[5m])`;
            const diskBytes = await queryPrometheus(diskQuery);

            // Convert to GB
            const memGB = memoryBytes / (1024 * 1024 * 1024);
            const diskGB = diskBytes / (1024 * 1024 * 1024);
            const netGB = networkBytes / (1024 * 1024 * 1024);

            const result = await meterProject(db, project.id, {
                cpu: cpuCores, mem: memGB, disk: diskGB, net: netGB,
            });
            if (!result || !result.metadata.billedSats) continue;
            const { oldBalance: lockedOldBalance, newBalance, metadata } = result;
            logger.info({ project_uuid: project.project_uuid, ...metadata, newBalance }, 'Billed project');

            // Check thresholds
            const notifiedThresholds = [];
            const crossed = getCrossedThresholds(lockedOldBalance, newBalance, notifiedThresholds);
            if (crossed.length > 0) {
                // Send emails for each crossed threshold
                const admins = await db('project_admins')
                    .join('users', 'users.identity_key', 'project_admins.identity_key')
                    .where({ 'project_admins.project_id': project.id })
                    .select('users.email');
                const emails = admins.map((a: any) => a.email);

                for (const threshold of crossed) {
                    await sendThresholdEmail(emails, project, newBalance, threshold);
                    await db('logs').insert({
                        project_id: project.id,
                        message: `Balance alert sent at threshold ${threshold}. Balance: ${newBalance}`
                    });
                    logger.info({ project_uuid: project.project_uuid }, `Sent balance alert at threshold ${threshold}. Balance: ${newBalance}`);
                }
            }
        } catch (error: any) {
            logger.error({
                project_uuid: project.project_uuid,
                error: error.message,
                alert: 'cars.cron.project_billing.failed',
            }, 'Failed to bill project');
        }
    }
}
