import { KafkaClient } from './client';

const topic = (name: string, partitions: number) => ({
  name,
  partitions: Array.from({ length: partitions }, (_, partitionId) => ({
    partitionId,
    leader: 0,
    replicas: [0],
    isr: [0],
  })),
});

function client(described: object[]) {
  const asked: { topics: object[] }[] = [];
  const kafka = new KafkaClient({ brokers: ['localhost:1'] } as never);
  Object.assign(kafka, {
    admin: async () => ({
      listTopics: async () => ['orders', '__consumer_offsets'],
      fetchTopicMetadata: async () => ({
        topics: [topic('orders', 3), topic('__consumer_offsets', 50)],
      }),
      describeConfigs: async () => ({ resources: described }),
      createTopics: async (request: { topics: object[] }) => {
        asked.push(request);
        return true;
      },
    }),
  });
  return { kafka, asked };
}

describe('a topic as it would be created again', () => {
  it('has only the settings that are its own, and is created with them', async () => {
    const { kafka, asked } = client([
      {
        resourceName: 'orders',
        errorCode: 0,
        configEntries: [
          { configName: 'retention.ms', configValue: '5', configSource: 1 },
          { configName: 'segment.bytes', configValue: '9', configSource: 5 },
          { configName: 'min.compaction', configValue: '2', configSource: 4 },
        ],
      },
    ]);
    const [spec, ...others] = await kafka.topicSpecs();
    expect(others).toEqual([]);
    expect(spec).toEqual({
      topic: 'orders',
      numPartitions: 3,
      replicationFactor: 1,
      configs: { 'retention.ms': '5' },
    });
    await kafka.createTopic(spec);
    expect(asked[0].topics).toEqual([
      expect.objectContaining({
        topic: 'orders',
        numPartitions: 3,
        configEntries: [{ name: 'retention.ms', value: '5' }],
      }),
    ]);
  });

  it('is not guessed when its settings cannot be read', async () => {
    const { kafka } = client([
      { resourceName: 'orders', errorCode: 29, configEntries: [] },
    ]);
    await expect(kafka.topicSpecs()).rejects.toThrow('cannot be read');
  });

  it('is made in one request with all the others, and is there when it is said to be', async () => {
    const { kafka, asked } = client([]);
    await kafka.createTopics([]);
    expect(asked).toEqual([]);
    await kafka.createTopics([{ topic: 'orders' }]);
    expect(asked).toEqual([expect.objectContaining({ waitForLeaders: false })]);
    await expect(
      kafka.createTopics([{ topic: 'orders' }, { topic: 'late' }]),
    ).rejects.toThrow('1 topics are not there');
  });
});
