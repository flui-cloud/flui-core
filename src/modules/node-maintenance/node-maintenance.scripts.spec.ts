import {
  NODE_STATUS_DIR,
  nodeBaselineScript,
} from './node-maintenance.scripts';

describe('node status for node_exporter', () => {
  it('lives outside the folder an own-server install keeps for root alone', () => {
    expect(NODE_STATUS_DIR.startsWith('/var/lib/flui/')).toBe(false);
  });

  it('moves a node_exporter that still reads the old folder, and leaves one already moved alone', () => {
    const script = nodeBaselineScript();

    expect(script).toContain(
      `grep -qE -- '--collector.textfile.directory=${NODE_STATUS_DIR}( |$)'`,
    );
    expect(script).toContain(
      `s#--collector.textfile.directory=[^ ]*#--collector.textfile.directory=${NODE_STATUS_DIR}#`,
    );
    expect(script).toContain(`out=${NODE_STATUS_DIR}/flui_node.prom`);
  });
});
