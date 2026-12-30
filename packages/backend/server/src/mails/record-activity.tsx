import { Content, P, Template, Title } from './components';

/** No extension-provided text, identity, record values or tracking URL. */
export function RecordActivity(_props: Record<string, never>) {
  return (
    <Template>
      <Title>New activity in AFFiNE</Title>
      <Content>
        <P>Open Notifications in AFFiNE to review your activity.</P>
        <P>You can change these alerts in your subscription settings.</P>
      </Content>
    </Template>
  );
}

RecordActivity.PreviewProps = {};
