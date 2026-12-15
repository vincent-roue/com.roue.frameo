// SPDX-License-Identifier: GPL-3.0-or-later
package main
import (
  "testing"
  "bytes"
  "context"
  "github.com/borje/unframeo/internal/frameo"
  "github.com/borje/unframeo/internal/frameo/pb"
)
// Reuse the bundled test's synthetic metadata, running it under each
// operation which requires the full inventory. No real frame or network.
func TestAuditInventory(t *testing.T) {
  for _,n := range []int{20,2000} {
    items := make([]*pb.MediaMetaData,n)
    for i:=range items { items[i]=&pb.MediaMetaData{MediaId:int64(i+1),CaptureDate:1793718000000,ReceiveDate:1793718000000} }
    message:=adapterFrame(t,frameo.TypeAllMediaMetaData,&pb.AllMediaMetaData{MediaMetaDataItems:items})
    for _,op:=range []string{"listMedia","deleteMedia","displayMedia","setMediaVisible"} {
      parts:=[][]byte{message}
      if len(message)>frameo.MaxMessage {parts=adapterParts(t,message,1)}
      wire:=&sequenceWire{messages:parts}
      transport:=&boundedTransport{Transport:wire,policy:policyForOperation(op,0)}
      result,err:=transport.Recv(context.Background())
      t.Logf("items=%d bytes=%d parts=%d op=%s identical=%v err=%v",n,len(message),len(parts),op,bytes.Equal(result,message),err)
      if err!=nil || !bytes.Equal(result,message) { t.Errorf("Unable to read valid inventory for %s",op) }
    }
  }
}
