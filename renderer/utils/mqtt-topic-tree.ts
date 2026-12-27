/** MQTT topics as a tree of levels, for the topic picker. */
import type { MqttTopicInfo } from '../../src/types/mqtt-trigger.js';

export interface TopicNode {
  name: string;
  /** Full topic up to this level. */
  path: string;
  /** Set when messages are published on this exact level; a level can be both topic and folder. */
  topic?: MqttTopicInfo;
  children: TopicNode[];
}

export interface TopicRow { node: TopicNode; depth: number; expanded: boolean }

export function buildTopicTree(topics: readonly MqttTopicInfo[]): TopicNode[] {
  const root: TopicNode = { name: '', path: '', children: [] };
  const byPath = new Map<string, TopicNode>();
  for (const topic of topics) {
    const levels = topic.topic.split('/');
    let parent = root;
    levels.forEach((name, i) => {
      const path = levels.slice(0, i + 1).join('/');
      let node = byPath.get(path);
      if (!node) {
        node = { name, path, children: [] };
        byPath.set(path, node);
        parent.children.push(node);
      }
      parent = node;
    });
    parent.topic = topic;
  }
  const sort = (nodes: TopicNode[]): TopicNode[] => {
    nodes.sort((a, b) => a.name.localeCompare(b.name));
    nodes.forEach(node => sort(node.children));
    return nodes;
  };
  return sort(root.children);
}

/** Paths of every folder above `topic`, so opening them reveals it. */
export function ancestorPaths(topic: string): string[] {
  const levels = topic.split('/');
  return levels.slice(0, -1).map((_, i) => levels.slice(0, i + 1).join('/'));
}

/** The rows on screen, top to bottom. */
export function visibleRows(nodes: readonly TopicNode[], isExpanded: (path: string) => boolean, depth = 0): TopicRow[] {
  return nodes.flatMap(node => {
    const expanded = node.children.length > 0 && isExpanded(node.path);
    return [{ node, depth, expanded }, ...(expanded ? visibleRows(node.children, isExpanded, depth + 1) : [])];
  });
}
