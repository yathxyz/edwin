type EdWidgetAction = 'prev' | 'next' | 'activate' | number;
type EdWidgetView = {
  start: number;
  end: number;
  from: number;
  to: number;
  name: string;
  text: string;
  kind: 'slider' | 'toggle' | 'pick' | 'button' | 'custom';
  ratio?: number;
  update(action: EdWidgetAction): string | null;
};
